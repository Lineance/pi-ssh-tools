// Password authentication support: an in-memory password store plus a local
// askpass broker that feeds credentials to the system ssh client without ever
// placing a secret in argv, in the ssh environment, or on disk.
//
// Mechanism (modeled on VS Code Remote-SSH's askpass, hardened further):
//   1. A local HTTP server listens on a per-process named pipe (Windows) or a
//      chmod-0600 unix socket (POSIX) under the user's private temp dir.
//   2. Spawning ssh injects SSH_ASKPASS / SSH_ASKPASS_REQUIRE=force / DISPLAY
//      plus PI_SSH_ASKPASS_* pointers. None of these contain the password.
//   3. When ssh needs a password it runs the askpass runner, which POSTs
//      {request: <prompt>, token} to the broker over the pipe. The broker
//      answers with the cached password or a masked TUI prompt, and the runner
//      relays the answer to ssh via stdout. The password only ever exists in
//      process memory and the pipe.
//   4. Each session remote gets its own HMAC token, so a request can be
//      attributed to the right session and other local processes cannot probe
//      passwords by connecting to the pipe (path randomness + token check).
//
// WSL transports cannot reach a Windows-side pipe from inside the WSL ssh
// client, so they use the documented env-var path instead: the password is
// forwarded via WSLENV to a 0700 helper script inside the WSL filesystem.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Information about one askpass request, for the interactive prompt. */
export type AskpassPromptInfo = {
	/** Session remote (alias) the request was attributed to. */
	remote: string;
	user?: string;
	host?: string;
	/** Raw prompt text from ssh; never echoed back to the user verbatim. */
	prompt: string;
};

export type AskpassPromptHandler = (info: AskpassPromptInfo) => Promise<string | undefined>;

/** Per-session password cache. Memory only: no persistence, no serialization. */
export class PasswordStore {
	private readonly entries = new Map<string, string>();

	set(remote: string, password: string): void {
		this.entries.set(remote, password);
	}

	get(remote: string): string | undefined {
		return this.entries.get(remote);
	}

	has(remote: string): boolean {
		return this.entries.has(remote);
	}

	clear(remote: string): void {
		this.entries.delete(remote);
	}

	clearAll(): void {
		this.entries.clear();
	}
}

// The askpass main script runs under the same Node binary that hosts pi. It
// relays the prompt to the broker over the IPC handle and prints the answer
// for ssh. String.raw keeps the shell/JS literals below verbatim.
export const ASKPASS_MAIN_SCRIPT = String.raw`#!/usr/bin/env node
// pi-ssh-tools askpass relay: prompt -> broker (HTTP over pipe) -> stdout.
// Never logs the prompt or the response; failures exit non-zero with no stdout.
import http from "node:http";
import fs from "node:fs";
const handle = process.env.PI_SSH_ASKPASS_HANDLE;
const token = process.env.PI_SSH_ASKPASS_TOKEN ?? "";
const prompt = process.argv.slice(2).join(" ");
if (!handle) {
	process.exit(1);
}
const req = http.request({ socketPath: handle, path: "/", method: "POST" }, (res) => {
	if (res.statusCode !== 200) {
		process.exit(1);
	}
	const chunks = [];
	res.setEncoding("utf8");
	res.on("data", (chunk) => chunks.push(chunk));
	res.on("end", () => {
		let parsed;
		try {
			parsed = JSON.parse(chunks.join(""));
		} catch {
			process.exit(1);
		}
		if (!parsed || parsed.canceled || typeof parsed.response !== "string") {
			process.exit(1);
		}
		// writeSync, not process.stdout.write: stdout is a pipe here, where the
		// async write plus immediate process.exit() could truncate the answer.
		try {
			fs.writeSync(1, parsed.response + "\n");
		} catch {
			// best effort; a failed write exits non-zero via the status below
		}
		process.exit(0);
	});
});
req.on("error", () => process.exit(1));
req.end(JSON.stringify({ request: prompt, token }));
`;

/** POSIX askpass runner: paths arrive via env, so the file itself holds no secret. */
export const ASKPASS_RUNNER_POSIX = `#!/bin/sh
exec "$PI_SSH_ASKPASS_NODE" "$PI_SSH_ASKPASS_MAIN" "$@"
`;

/**
 * Windows askpass runner (.cmd); executed by Win32-OpenSSH via CreateProcess.
 *
 * Deliberately does NOT forward arguments: cmd.exe re-parses the command line
 * with its own quoting rules (MSVCRT \" escapes are not honored), so a
 * server-controlled prompt containing " or % could break out of quoting and
 * execute commands. The prompt is display-only metadata; the broker falls back
 * to the session remote id when it is missing.
 */
export const ASKPASS_RUNNER_WINDOWS = [
	"@echo off",
	'"%PI_SSH_ASKPASS_NODE%" "%PI_SSH_ASKPASS_MAIN%"',
	"",
].join("\r\n");

/** Helper content: echoes the forwarded password. Installed with 0700 perms. */
export const WSL_ASKPASS_HELPER_SCRIPT = String.raw`#!/bin/sh
printf '%s\n' "$PI_SSH_PASSWORD"
`;

/**
 * Environment injected into ssh spawns for pipe-based transports (POSIX and
 * Windows native). Contains no secret: the password reaches ssh only through
 * the askpass runner's stdout at auth time.
 */
export function buildAskpassSpawnEnv(options: {
	handle: string;
	token: string;
	runnerPath: string;
	mainPath: string;
}): Record<string, string> {
	return {
		SSH_ASKPASS: options.runnerPath,
		// Required on OpenSSH >= 8.4 (and by Win32-OpenSSH >= 8.6); ignored by
		// older builds, which fall back to "no tty + DISPLAY set".
		SSH_ASKPASS_REQUIRE: "force",
		DISPLAY: process.env.DISPLAY || ":0",
		PI_SSH_ASKPASS_NODE: process.execPath,
		PI_SSH_ASKPASS_MAIN: options.mainPath,
		PI_SSH_ASKPASS_HANDLE: options.handle,
		PI_SSH_ASKPASS_TOKEN: options.token,
	};
}

/**
 * Environment injected into wsl.exe spawns so the password reaches the ssh
 * client inside WSL. The password does appear in the wsl.exe environment
 * (same-user readable only) — this is the documented trade-off for transports
 * that cannot reach the Windows-side pipe. WSLENV entries are appended to any
 * user-configured value.
 */
export function buildWslPasswordSpawnEnv(password: string, helperPath: string): Record<string, string> {
	const forwards = ["PI_SSH_PASSWORD", "SSH_ASKPASS", "SSH_ASKPASS_REQUIRE", "DISPLAY"]
		.map((name) => `${name}/u`)
		.join(":");
	const existing = process.env.WSLENV;
	return {
		PI_SSH_PASSWORD: password,
		SSH_ASKPASS: helperPath,
		SSH_ASKPASS_REQUIRE: "force",
		DISPLAY: process.env.DISPLAY || ":0",
		WSLENV: existing ? `${existing}:${forwards}` : forwards,
	};
}

/**
 * Extracts a displayable user/host pair from an ssh prompt. Everything that
 * does not match a conservative charset is dropped, so server-controlled
 * prompt text never reaches the TUI (no escape-sequence injection).
 */
export function parsePasswordPrompt(prompt: string): { user?: string; host?: string } {
	const safe = (value: string | undefined): string | undefined =>
		value && /^[\w.@%:+\[\]-]{1,255}$/.test(value) ? value : undefined;
	const out: { user?: string; host?: string } = {};
	const both = prompt.match(/^([^@\s]+)@(.+?)'s password:?\s*$/);
	if (both) {
		const user = safe(both[1]);
		const host = safe(both[2]);
		if (user) out.user = user;
		if (host) out.host = host;
		return out;
	}
	const userOnly = prompt.match(/^([^@\s]+)'s password:?\s*$/);
	if (userOnly) {
		const user = safe(userOnly[1]);
		if (user) out.user = user;
	}
	return out;
}

/**
 * Whether an askpass prompt looks like a login-password prompt (as opposed to
 * a key passphrase or a generic keyboard-interactive challenge). Only these
 * answers are cached as the host's password. An empty prompt (Windows runner
 * does not forward argv, see ASKPASS_RUNNER_WINDOWS) is treated as one.
 */
export function isPasswordStylePrompt(prompt: string): boolean {
	const trimmed = prompt.trim();
	if (trimmed.length === 0) {
		return true;
	}
	return !/passphrase|verification code|passcode|token|challenge/i.test(trimmed) && /password/i.test(trimmed);
}

type BrokerOptions = {
	/** Answers askpass requests interactively; absence forces "canceled". */
	prompt?: AskpassPromptHandler;
	/** Gate checked before prompting (e.g. "a TUI is available"). */
	canPrompt?: () => boolean;
	/** Per-request timeout; the broker answers "canceled" when it lapses. */
	promptTimeoutMs?: number;
};

type RunnerFiles = {
	dir: string;
	runnerPath: string;
	mainPath: string;
};

/**
 * Local askpass broker: password store + IPC server + runner files.
 *
 * Security notes:
 * - The IPC endpoint requires a per-remote HMAC token (timing-safe compare),
 *   lives on a random pipe name / 0600 socket under the user's private temp
 *   dir, and is torn down with the broker.
 * - Passwords live only in `passwords` (Map) and transit the pipe once per
 *   prompt. Nothing is written to disk except the secret-free runner scripts.
 */
export class AskpassBroker {
	readonly passwords = new PasswordStore();
	prompt: AskpassPromptHandler | null;
	canPrompt: () => boolean;
	private readonly promptTimeoutMs: number;
	private server: Server | null = null;
	private handlePath: string | null = null;
	private runnerDir: string | null = null;
	private runnerPath: string | null = null;
	private mainPath: string | null = null;
	private readonly secret = randomBytes(32);
	private readonly tokenToRemote = new Map<string, string>();
	private readonly inflight = new Map<string, Promise<string | undefined>>();
	private starting: Promise<string | null> | null = null;
	/** Bumped by stop() so a finishing startOnce cannot resurrect the endpoint. */
	private generation = 0;

	constructor(options: BrokerOptions = {}) {
		this.prompt = options.prompt ?? null;
		this.canPrompt = options.canPrompt ?? (() => false);
		this.promptTimeoutMs = options.promptTimeoutMs ?? 120_000;
	}

	/** Deterministic per-remote capability token for the IPC endpoint. */
	tokenFor(remote: string): string {
		return createHmac("sha256", this.secret).update(`askpass:${remote}`).digest("base64url");
	}

	/** Constant-time token match (value comparison, not lookup timing). */
	private matchToken(presented: string): string | undefined {
		const expected = Buffer.from(presented);
		for (const [token, remote] of this.tokenToRemote) {
			const candidate = Buffer.from(token);
			if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
				return remote;
			}
		}
		return undefined;
	}

	/**
	 * Starts the IPC server and materializes the runner files. Idempotent.
	 * Returns the IPC handle path, or null when the endpoint cannot be created.
	 */
	async ensureStarted(): Promise<string | null> {
		if (this.handlePath) {
			return this.handlePath;
		}
		this.starting ??= this.startOnce().catch(() => null);
		const handle = await this.starting;
		this.starting = null;
		return handle;
	}

	private async startOnce(): Promise<string> {
		const generation = this.generation;
		const handlePath =
			process.platform === "win32"
				? `\\\\.\\pipe\\pi-ssh-askpass-${randomBytes(16).toString("hex")}`
				: join(tmpdir(), `pi-ssh-askpass-${randomBytes(16).toString("hex")}.sock`);
		const files = this.writeRunnerFiles();
		const server = createServer((req, res) => {
			void this.handleRequest(req, res);
		});
		try {
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(handlePath, () => resolve());
			});
		} catch (error) {
			server.close();
			this.removeRunnerFiles(files);
			throw error;
		}
		if (generation !== this.generation) {
			// stop() ran while we were starting: tear everything back down
			// instead of resurrecting a closed endpoint.
			server.closeAllConnections?.();
			server.close();
			if (process.platform !== "win32") {
				try {
					rmSync(handlePath, { force: true });
				} catch {
					// already gone
				}
			}
			this.removeRunnerFiles(files);
			throw new Error("askpass broker stopped during startup");
		}
		if (process.platform !== "win32") {
			// Default unix socket perms follow the umask (often 0755); restrict to
			// the owning user explicitly.
			try {
				chmodSync(handlePath, 0o600);
			} catch {
				// best effort; the token check below still guards the endpoint
			}
		}
		this.server = server;
		this.handlePath = handlePath;
		this.runnerDir = files.dir;
		this.runnerPath = files.runnerPath;
		this.mainPath = files.mainPath;
		return handlePath;
	}

	private writeRunnerFiles(): RunnerFiles {
		const dir = join(tmpdir(), `pi-ssh-askpass-${randomBytes(8).toString("hex")}`);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		writeFileSync(join(dir, "askpass-main.mjs"), ASKPASS_MAIN_SCRIPT, { mode: 0o600 });
		const runnerPath =
			process.platform === "win32" ? join(dir, "askpass.cmd") : join(dir, "askpass.sh");
		writeFileSync(
			runnerPath,
			process.platform === "win32" ? ASKPASS_RUNNER_WINDOWS : ASKPASS_RUNNER_POSIX,
			{ mode: 0o700 },
		);
		return { dir, runnerPath, mainPath: join(dir, "askpass-main.mjs") };
	}

	private removeRunnerFiles(files: RunnerFiles): void {
		try {
			rmSync(files.dir, { recursive: true, force: true });
		} catch {
			// best effort
		}
	}

	/** Stops the server and removes the runner dir. Idempotent. */
	async stop(): Promise<void> {
		this.generation += 1;
		this.tokenToRemote.clear();
		this.starting = null;
		const server = this.server;
		const handlePath = this.handlePath;
		const runnerDir = this.runnerDir;
		this.server = null;
		this.handlePath = null;
		this.runnerDir = null;
		this.runnerPath = null;
		this.mainPath = null;
		if (server) {
			// Do not let a hung askpass client keep /ssh off waiting; in-flight
			// requests are dead once the tokens are cleared anyway.
			server.closeAllConnections?.();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
		if (process.platform !== "win32" && handlePath) {
			try {
				rmSync(handlePath, { force: true });
			} catch {
				// already gone
			}
		}
		if (runnerDir) {
			this.removeRunnerFiles({ dir: runnerDir, runnerPath: "", mainPath: "" });
		}
	}

	/**
	 * Spawn env for pipe-based transports. Arms the endpoint for this remote
	 * (token registered) and starts the server if needed. Returns null when the
	 * endpoint is unavailable or there is no way to answer a prompt, in which
	 * case callers must not enable password authentication (BatchMode stays on).
	 */
	async pipeSpawnEnv(remote: string): Promise<Record<string, string> | null> {
		if (!this.has(remote) && !this.canPrompt()) {
			return null;
		}
		const handle = await this.ensureStarted();
		if (!handle || !this.runnerPath || !this.mainPath) {
			return null;
		}
		const token = this.tokenFor(remote);
		this.tokenToRemote.set(token, remote);
		return buildAskpassSpawnEnv({ handle, token, runnerPath: this.runnerPath, mainPath: this.mainPath });
	}

	/**
	 * Cached password for WSL transports, or null. WSL never prompts from the
	 * spawn path: the password is captured only after an auth failure, via
	 * promptOnce from the /ssh command flow, and reused from then on.
	 */
	wslPassword(remote: string): string | null {
		return this.passwords.get(remote) ?? null;
	}

	/**
	 * Single-flight interactive prompt per remote, shared by the /ssh command
	 * flow and the askpass server: concurrent requests for the same remote get
	 * one dialog and one answer instead of stacked dialogs.
	 */
	private promptForRemote(remote: string, info: AskpassPromptInfo): Promise<string | undefined> {
		const existing = this.inflight.get(remote);
		if (existing) {
			return existing;
		}
		const attempt = (async () => {
			if (!this.prompt || !this.canPrompt()) {
				return undefined;
			}
			try {
				return await this.prompt(info);
			} catch {
				return undefined;
			}
		})();
		this.inflight.set(remote, attempt);
		void attempt.finally(() => this.inflight.delete(remote));
		return attempt;
	}

	/** Asks for a password once (used after an auth failure by the /ssh flow). */
	promptOnce(remote: string): Promise<string | undefined> {
		return this.promptForRemote(remote, { remote, prompt: "password" });
	}

	has(remote: string): boolean {
		return this.passwords.has(remote);
	}

	clear(remote: string): void {
		this.passwords.clear(remote);
		for (const [token, registered] of this.tokenToRemote) {
			if (registered === remote) {
				this.tokenToRemote.delete(token);
			}
		}
	}

	clearAll(): void {
		this.passwords.clearAll();
		this.tokenToRemote.clear();
	}

	private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const fail = (status: number) => {
			res.writeHead(status, { "Content-Type": "text/plain" });
			res.end();
		};
		if (req.method !== "POST") {
			fail(405);
			return;
		}
		const chunks: Buffer[] = [];
		let size = 0;
		req.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size <= 4096) {
				chunks.push(chunk);
			}
		});
		req.on("end", () => {
			void this.respondToRequest(chunks.join(""), res).catch(() => fail(500));
		});
		req.on("error", () => fail(400));
	}

	private async respondToRequest(body: string, res: ServerResponse): Promise<void> {
		let parsed: { request?: unknown; token?: unknown };
		try {
			parsed = JSON.parse(body);
		} catch {
			res.writeHead(400, { "Content-Type": "text/plain" });
			res.end();
			return;
		}
		const token = typeof parsed.token === "string" ? parsed.token : "";
		const prompt = typeof parsed.request === "string" ? parsed.request : "";
		const remote = this.matchToken(token);
		if (!remote) {
			res.writeHead(403, { "Content-Type": "text/plain" });
			res.end();
			return;
		}
		const respond = (payload: Record<string, unknown>) => {
			if (!res.writableEnded) {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify(payload));
			}
		};

		// A stored password answers silently; otherwise ask the user once and
		// remember the answer until an auth failure clears it (the /ssh flow).
		const cached = this.passwords.get(remote);
		if (cached !== undefined) {
			respond({ response: cached });
			return;
		}
		const { user, host } = parsePasswordPrompt(prompt);
		if (!this.canPrompt() || !this.prompt) {
			respond({ canceled: true });
			return;
		}
		// Single-flight: a concurrent second connection for the same remote joins
		// this dialog instead of stacking a second one.
		const inflight = this.promptForRemote(remote, { remote, user, host, prompt });
		let answer: string | undefined;
		let timer: NodeJS.Timeout | undefined;
		try {
			answer = await Promise.race([
				inflight,
				new Promise<undefined>((resolve) => {
					timer = setTimeout(() => resolve(undefined), this.promptTimeoutMs);
				}),
			]);
		} catch {
			answer = undefined;
		} finally {
			// The race timer must not hold the event loop open after an answer.
			clearTimeout(timer);
		}
		if (answer === undefined) {
			// ssh gets "canceled" now; a late answer still lands in the cache so
			// the next connection attempt can use it instead of asking again.
			void inflight.then((late) => {
				if (typeof late === "string" && late.length > 0 && isPasswordStylePrompt(prompt)) {
					this.passwords.set(remote, late);
				}
			});
			respond({ canceled: true });
			return;
		}
		if (isPasswordStylePrompt(prompt)) {
			// Only password-shaped prompts are cached: a key passphrase answered
			// in the same dialog must not become this host's login password.
			this.passwords.set(remote, answer);
		}
		respond({ response: answer });
	}
}
