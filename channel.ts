// Persistent command channel over a single long-lived SSH connection.
//
// One `ssh host` process is spawned per session. Commands are written into its
// stdin as base64 frames; each frame is decoded to a temp file inside the remote
// shell and executed as a *separate* child shell with stdin redirected from a
// file. That keeps the protocol stream untouchable by the command itself, so
// `cat`, `read`, or an inner `ssh` cannot swallow the next request.
//
// Cost per command is a pipe write plus a remote fork: a few milliseconds, no
// new TCP connection, no re-authentication. This is what keeps an agentic
// session under a host's connection rate limit.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";

export type ChannelResult = { stdout: Buffer; stderr: Buffer; exitCode: number | null };

export type ChannelExecOptions = {
	stdin?: string | Buffer;
	signal?: AbortSignal;
	onStdoutData?: (data: Buffer) => void;
	timeoutSeconds?: number;
};

const SOH = "\u0001";

// Runs inside the remote shell, reading framed requests from stdin.
// `read` consumes one byte at a time, so no request bytes are lost to readahead.
//
// Commands run in the background so the loop can consume KILL frames while one
// executes (cancel without dropping the connection). Under bash the wait polls
// stdin with 10ms `read -t` timeouts; other POSIX shells fall back to plain
// foreground execution — cancels then surface through the client's grace timer,
// which tears the channel down as before. A RUN frame arriving during execution
// is spilled and processed after the running command finishes; the client
// serializes requests, so at most one line can ever be spilled.
export const CHANNEL_LOOP = [
	// Keep the request temp files private: on multi-user hosts they can contain
	// file contents that ssh_write is sending to the remote.
	"umask 077",
	"d=${TMPDIR:-/tmp}/pi-channel-$$",
	'mkdir -p -- "$d" || exit 1',
	"trap 'rm -rf \"$d\"' EXIT",
	// GNU base64 uses -d, BSD/macOS uses -D; fail before reading stdin so the retry works.
	"b64dec() { base64 -d 2>/dev/null || base64 -D 2>/dev/null; }",
	"spill=",
	// Soft cancel needs fractional `read -t` polling (bash 4+). macOS ships bash
	// 3.2, where `-t 0.01` is a usage error (exit 2): probe once and fall back to
	// foreground execution there — cancels then surface through the client's
	// grace timer instead.
	'CANCEL=0',
	'if [ -n "${BASH_VERSION:-}" ]; then',
	'  rc=0',
	'  read -r -t 0.01 _cancel_probe </dev/null 2>/dev/null || rc=$?',
	'  [ "$rc" -ne 2 ] && CANCEL=1',
	"fi",
	"while :; do",
	'  if [ -n "$spill" ]; then',
	"    IFS=' ' read -r tag tok stdb64 scriptb64 <<EOF_SPILL",
	"$spill",
	"EOF_SPILL",
	'    spill=""',
	"  else",
	"    IFS=' ' read -r tag tok stdb64 scriptb64 || break",
	"  fi",
	'  [ "$tag" = RUN ] || continue',
	'  case "$tok" in *[!A-Za-z0-9]*) continue ;; esac',
	'  if ! printf %s "$scriptb64" | b64dec > "$d/$tok.sh"; then',
	"    printf '\\001%s:START\\001\\001%s:CODE:126\\001\\001%s:ERR:\\001' \"$tok\" \"$tok\" \"$tok\"",
	"    continue",
	"  fi",
	'  if [ "$stdb64" = "-" ]; then : > "$d/$tok.in"; elif ! printf %s "$stdb64" | b64dec > "$d/$tok.in"; then : > "$d/$tok.in"; fi',
	"  printf '\\001%s:START\\001' \"$tok\"",
	'  if [ -n "${BASH_VERSION:-}" ]; then',
	'    bash "$d/$tok.sh" < "$d/$tok.in" 2> "$d/$tok.err" &',
	"    cpid=$!",
	'    while kill -0 "$cpid" 2>/dev/null; do',
	'      ntag=""; ntok=""; nstd=""; nscript=""',
	"      IFS=' ' read -r -t 0.01 ntag ntok nstd nscript",
	"      rc=$?",
	'      if [ "$rc" -eq 0 ]; then',
	'        if [ "$ntag" = KILL ] && [ "$ntok" = "$tok" ]; then',
	'          kill "$cpid" 2>/dev/null',
	'        elif [ "$ntag" = RUN ]; then',
	'          spill="$ntag $ntok $nstd $nscript"',
	"          break",
	"        fi",
	'      elif [ "$rc" -gt 128 ]; then',
	"        : # read timed out: keep polling while the command is alive",
	"      else",
	"        break # EOF or a real read error: stop consuming, wait the command out",
	"      fi",
	"    done",
	'    wait "$cpid" 2>/dev/null',
	"    code=$?",
	"  else",
	'    bash "$d/$tok.sh" < "$d/$tok.in" 2> "$d/$tok.err"',
	"    code=$?",
	"  fi",
	"  printf '\\001%s:CODE:%s\\001' \"$tok\" \"$code\"",
	'  err=$(base64 -w0 < "$d/$tok.err" 2>/dev/null || base64 < "$d/$tok.err" | tr -d "\\n")',
	"  printf '\\001%s:ERR:%s\\001' \"$tok\" \"$err\"",
	'  rm -f "$d/$tok.sh" "$d/$tok.in" "$d/$tok.err"',
	"done",
].join("\n");

export type ChannelSpec = {
	/** Program that ends up running CHANNEL_LOOP with a clean stdin. */
	program: string;
	args: string[];
	label: string;
	/**
	 * Extra environment for the ssh process (merged over process.env); used for
	 * askpass. Never logged. The password itself travels through the askpass
	 * pipe at auth time, not through this object (WSL forwards via WSLENV).
	 */
	env?: NodeJS.ProcessEnv;
};

type Pending = {
	tok: string;
	child: ChildProcess;
	stdout: Buffer[];
	stderr: Buffer;
	exitCode: number | null;
	phase: 0 | 1 | 2 | 3 | 4;
	/** True once the remote loop emitted START: the command has begun. */
	sawStart: boolean;
	resolve: (value: ChannelResult) => void;
	reject: (error: Error) => void;
	onStdoutData?: (data: Buffer) => void;
	timer?: NodeJS.Timeout;
	cleanup: () => void;
};

export class PersistChannel {
	private readonly spec: ChannelSpec;
	private readonly onLog?: (line: string) => void;
	private child: ChildProcess | null = null;
	private buf: Buffer = Buffer.alloc(0);
	private pending: Pending | null = null;
	private queue: Promise<unknown> = Promise.resolve();
	private seq = 0;
	private spawns = 0;
	private lastError: string | null = null;
	private disposed = false;
	/** In-flight cancels awaiting remote confirmation: tok → escalation timer. */
	private cancelled = new Map<string, NodeJS.Timeout>();
	/**
	 * How long a cancel may stay unconfirmed before the channel is torn down the
	 * old way (remote loop without KILL support, or a command ignoring SIGTERM).
	 * Static so tests can shorten it.
	 */
	static cancelGraceMs = 8000;

	constructor(spec: ChannelSpec, onLog?: (line: string) => void) {
		this.spec = spec;
		this.onLog = onLog;
	}

	get alive(): boolean {
		return this.child !== null && this.child.exitCode === null && !this.child.killed;
	}

	/** Number of SSH connections this channel opened (1 per session without aborts). */
	get connections(): number {
		return this.spawns;
	}

	get error(): string | null {
		return this.lastError;
	}

	private start(): void {
		if (this.alive || this.disposed) {
			return;
		}
		this.spawns += 1;
		const child = spawn(this.spec.program, this.spec.args, {
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
			env: this.spec.env ? { ...process.env, ...this.spec.env } : undefined,
		});
		this.child = child;
		this.buf = Buffer.alloc(0);

		// Writing to a dead pipe must not raise an unhandled 'error' event;
		// the 'close' handler rejects the pending request instead.
		child.stdin?.on("error", () => {});
		child.stdout?.on("data", (data: Buffer) => this.consume(data));
		child.stderr?.on("data", (data: Buffer) => {
			const text = data.toString("utf8").trim();
			if (!text) {
				return;
			}
			// Diagnostics only. Login banners and MOTD lines are normal stderr
			// traffic on real hosts; fatal failures (auth, host key) also close
			// the child, and that is where pending requests are rejected.
			this.lastError = text.split("\n").slice(-3).join(" | ");
			this.onLog?.(text);
		});
		const ch = child;
		child.on("error", (error) => {
			this.lastError = error.message;
			this.failChild(ch, new Error(`SSH channel failed to start: ${error.message}`));
		});
		child.on("close", (code) => {
			// A replacement child may already be running after a timeout/abort;
			// only the owner cleans up state and fails its own request.
			if (this.child === ch) {
				this.child = null;
				this.buf = Buffer.alloc(0);
			}
			const message = `SSH channel closed (exit ${code ?? "?"}${this.lastError ? `: ${this.lastError}` : ""})`;
			this.failChild(ch, new Error(message));
		});
	}

	private failChild(child: ChildProcess, error: Error): void {
		const pending = this.pending;
		if (pending?.child !== child) {
			return;
		}
		// Tells callers whether the command may have started: with no START frame
		// it never began, so a transport-level retry cannot duplicate side effects.
		error.commandMayHaveRun = pending.sawStart;
		this.fail(error);
	}

	private fail(error: Error): void {
		const pending = this.pending;
		this.pending = null;
		if (pending) {
			clearTimeout(pending.timer);
			pending.cleanup();
			pending.reject(error);
		}
	}

	exec(script: string, options: ChannelExecOptions = {}): Promise<ChannelResult> {
		// Serialize: the remote loop handles one request at a time.
		const run = () => this.runOnce(script, options);
		const next = this.queue.then(run, run);
		this.queue = next.catch(() => {});
		return next;
	}

	private runOnce(script: string, options: ChannelExecOptions): Promise<ChannelResult> {
		if (this.disposed) {
			return Promise.reject(new Error("SSH channel is closed"));
		}
		if (options.signal?.aborted) {
			return Promise.reject(new Error("aborted"));
		}
		this.start();
		const child = this.child;
		if (!child?.stdin) {
			return Promise.reject(new Error("SSH channel is not running"));
		}

		const tok = `c${++this.seq}${randomBytes(4).toString("hex")}`;
		// An empty stdin must encode as "-", not as an empty base64 field: the
		// remote `read` collapses whitespace runs, which would shift the fields.
		const stdinB64 =
			options.stdin === undefined || options.stdin.length === 0
				? "-"
				: Buffer.from(options.stdin).toString("base64");
		const line = `RUN ${tok} ${stdinB64} ${Buffer.from(script).toString("base64")}\n`;

		const { promise, resolve, reject } = Promise.withResolvers<ChannelResult>();

		const onAbort = () => {
			// Soft-cancel: the KILL frame stops the remote command; the channel and
			// its connection survive. The grace timer escalates to a hard kill if
			// the remote loop cannot confirm the cancel.
			this.lastError = "aborted by user";
			this.sendKill(tok);
			const pending = this.pending;
			this.pending = null;
			clearTimeout(pending?.timer);
			pending?.cleanup();
			reject(new Error("aborted"));
		};

		const cleanup = () => {
			options.signal?.removeEventListener("abort", onAbort);
		};

		const timer =
			typeof options.timeoutSeconds === "number" && options.timeoutSeconds > 0
				? setTimeout(() => {
						this.lastError = `timeout after ${options.timeoutSeconds}s`;
						this.sendKill(tok);
						this.fail(new Error(`timeout:${options.timeoutSeconds}`));
					}, options.timeoutSeconds * 1000)
				: undefined;

		this.pending = {
			tok,
			child,
			stdout: [],
			stderr: Buffer.alloc(0),
			exitCode: null,
			phase: 0,
			sawStart: false,
			resolve,
			reject,
			onStdoutData: options.onStdoutData,
			timer,
			cleanup,
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });
		try {
			child.stdin?.write(line);
		} catch (error) {
			this.fail(new Error(`SSH channel write failed: ${error instanceof Error ? error.message : String(error)}`));
		}
		return promise;
	}

	/**
	 * Asks the remote loop to stop the command for `tok`. The channel stays up:
	 * the loop replies with the (killed) exit code and keeps serving requests.
	 * If the cancel is not confirmed within the grace window, the connection is
	 * torn down — that covers remote loops without KILL support and commands
	 * that ignore SIGTERM.
	 */
	private sendKill(tok: string): void {
		const child = this.child;
		if (!child?.stdin) {
			return;
		}
		this.cancelled.set(
			tok,
			setTimeout(() => {
				if (!this.cancelled.delete(tok)) {
					return;
				}
				this.lastError = `cancel of ${tok} not confirmed; restarting channel`;
				// Only tear down the child this cancel belongs to; the channel may
				// have reconnected meanwhile.
				if (this.child === child) {
					this.child = null;
					child.kill();
				}
			}, PersistChannel.cancelGraceMs),
		);
		try {
			child.stdin.write(`KILL ${tok}\n`);
		} catch {
			// dead pipe: the pending request is failed by the close handler
		}
	}

	private consume(chunk: Buffer): void {
		this.buf = Buffer.concat([this.buf, chunk]);
		// Cancel confirmations must be detected even though the cancelled request's
		// pending was already rejected: late CODE frames arrive while idle.
		if (this.cancelled.size > 0) {
			for (const [tok, grace] of this.cancelled) {
				if (this.buf.includes(Buffer.from(`${SOH}${tok}:CODE:`))) {
					clearTimeout(grace);
					this.cancelled.delete(tok);
				}
			}
		}
		const pending = this.pending;
		if (!pending) {
			// Output that arrives while idle (cancelled command's late frames,
			// background job output) is kept in the buffer; the next request's
			// phase 0 discards everything up to its own START marker.
			return;
		}
		const startMarker = Buffer.from(`${SOH}${pending.tok}:START${SOH}`);
		const codeMarker = Buffer.from(`${SOH}${pending.tok}:CODE:`);
		const errMarker = Buffer.from(`${SOH}${pending.tok}:ERR:`);

		for (;;) {
			if (pending.phase === 0) {
				const index = this.buf.indexOf(startMarker);
				if (index < 0) {
					// A slow network read can split the START marker across chunks;
					// keep a marker-sized tail instead of dropping the partial bytes.
					const keep = startMarker.length - 1;
					if (this.buf.length > keep) {
						this.buf = this.buf.subarray(this.buf.length - keep);
					}
					return;
				}
				this.buf = this.buf.subarray(index + startMarker.length);
				pending.sawStart = true;
				pending.phase = 1;
				continue;
			}
			if (pending.phase === 1) {
				const index = this.buf.indexOf(codeMarker);
				if (index < 0) {
					const keep = codeMarker.length;
					if (this.buf.length > keep) {
						const body = this.buf.subarray(0, this.buf.length - keep);
						pending.stdout.push(body);
						pending.onStdoutData?.(body);
						this.buf = this.buf.subarray(this.buf.length - keep);
					}
					return;
				}
				const body = this.buf.subarray(0, index);
				pending.stdout.push(body);
				pending.onStdoutData?.(body);
				this.buf = this.buf.subarray(index + codeMarker.length);
				pending.phase = 2;
				continue;
			}
			if (pending.phase === 2) {
				const end = this.buf.indexOf(SOH);
				if (end < 0) {
					return;
				}
				const parsed = Number(this.buf.subarray(0, end).toString("utf8"));
				pending.exitCode = Number.isFinite(parsed) ? parsed : null;
				this.buf = this.buf.subarray(end + 1);
				pending.phase = 3;
				continue;
			}
			if (pending.phase === 3) {
				const index = this.buf.indexOf(errMarker);
				if (index < 0) {
					return;
				}
				this.buf = this.buf.subarray(index + errMarker.length);
				pending.phase = 4;
				continue;
			}
			const end = this.buf.indexOf(SOH);
			if (end < 0) {
				return;
			}
			pending.stderr = Buffer.from(this.buf.subarray(0, end).toString("utf8"), "base64");
			this.buf = this.buf.subarray(end + 1);
			this.pending = null;
			clearTimeout(pending.timer);
			pending.cleanup();
			pending.resolve({
				stdout: Buffer.concat(pending.stdout),
				stderr: pending.stderr,
				exitCode: pending.exitCode,
			});
			return;
		}
	}

	close(): void {
		this.disposed = true;
		for (const grace of this.cancelled.values()) {
			clearTimeout(grace);
		}
		this.cancelled.clear();
		const pending = this.pending;
		this.pending = null;
		if (pending) {
			clearTimeout(pending.timer);
			pending.cleanup();
			pending.reject(new Error("SSH channel closed"));
		}
		try {
			this.child?.stdin?.end();
			this.child?.kill();
		} catch {
			// already gone
		}
		this.child = null;
	}
}
