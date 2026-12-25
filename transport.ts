// Transport layer: config resolution, ssh invocation builders, and the Transport
// abstraction that unifies session-channel transports (ssh-session / wsl-session)
// with one-shot transports (native / wsl, optionally ControlMaster-multiplexed).
//
// Everything here is platform neutral: wsl transports are only selectable on
// Windows (wsl.exe probe) and fall back to ssh-session elsewhere, while native
// transports work on any POSIX system as well as Windows without muxing.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { CHANNEL_LOOP, PersistChannel } from "./channel.ts";
import { buildWslPasswordSpawnEnv, WSL_ASKPASS_HELPER_SCRIPT } from "./askpass.ts";

export type TransportKind = "native" | "wsl" | "ssh-session" | "wsl-session";

export type SshToolsConfig = {
	transport: TransportKind;
	wslDistro?: string;
	sshBinary: string;
	multiplex: boolean;
	controlPath: string;
	controlPersist: string;
	serverAliveInterval: number;
	serverAliveCountMax: number;
	connectTimeout: number;
	batchMode: boolean;
	acceptNewHostKey: boolean;
	sessionDir: string;
	sessionShell: string;
	warnings: string[];
};

export function isSessionKind(transport: TransportKind): boolean {
	return transport === "ssh-session" || transport === "wsl-session";
}

export function isSessionTransport(config: SshToolsConfig): boolean {
	return isSessionKind(config.transport);
}

export type SshInvocation = { program: string; args: string[] };

export type ExecResult = {
	stdout: Buffer;
	stderr: Buffer;
	exitCode: number | null;
};

/** Channel failures annotated by PersistChannel.failChild. */
export type ExecError = Error & { commandMayHaveRun?: boolean };

export type TransportExecOptions = {
	stdin?: string | Buffer;
	signal?: AbortSignal;
	onStdoutData?: (data: Buffer) => void;
	timeoutSeconds?: number;
	/**
	 * Extra environment for this spawn (merged over process.env). Callers must
	 * only pass askpass env from the broker; it is never logged or persisted.
	 */
	env?: NodeJS.ProcessEnv;
};

/**
 * Provides per-spawn askpass environment. Set by the extension entry point;
 * returning undefined means password authentication stays unavailable for
 * this spawn (BatchMode behavior is unchanged). Errors are swallowed to
 * undefined so provider failures can never leak into spawn arguments or logs.
 */
export type AskpassEnvProvider = (
	remote: string,
	config: SshToolsConfig,
) => Promise<NodeJS.ProcessEnv | undefined>;

let askpassEnvProvider: AskpassEnvProvider | undefined;

export function setAskpassEnvProvider(provider: AskpassEnvProvider | undefined): void {
	askpassEnvProvider = provider;
}

/**
 * Notified when a password-armed spawn fails with ssh's auth-denied signature
 * (exit 255 + "Permission denied"), including background reconnects that never
 * pass through the /ssh command flow. The extension uses this to drop the
 * stale cached password for that remote.
 */
export type AskpassAuthDeniedHandler = (remote: string) => void;

let askpassAuthDeniedHandler: AskpassAuthDeniedHandler | undefined;

export function setAskpassAuthDeniedHandler(handler: AskpassAuthDeniedHandler | undefined): void {
	askpassAuthDeniedHandler = handler;
}

function noteAskpassAuthDenied(remote: string): void {
	try {
		askpassAuthDeniedHandler?.(remote);
	} catch {
		// handler errors must never break the transport error path
	}
}

async function resolveAskpassEnv(
	remote: string,
	config: SshToolsConfig,
): Promise<NodeJS.ProcessEnv | undefined> {
	try {
		return (await askpassEnvProvider?.(remote, config)) ?? undefined;
	} catch {
		return undefined;
	}
}

const SSH_TOOLS_CONFIG_PATH = join(homedir(), ".pi", "ssh-tools.json");

type RawSshToolsConfig = Record<string, unknown>;

const KNOWN_RAW_KEYS: Record<string, true> = {
	transport: true,
	wslDistro: true,
	sshBinary: true,
	multiplex: true,
	controlPath: true,
	controlPersist: true,
	serverAliveInterval: true,
	serverAliveCountMax: true,
	connectTimeout: true,
	batchMode: true,
	acceptNewHostKey: true,
	sessionDir: true,
	sessionShell: true,
};

function defaultControlPath(transport: TransportKind): string {
	return transport === "wsl" || transport === "wsl-session"
		? "/tmp/pi-ssh-mux/%C"
		: join(tmpdir(), "pi-ssh-mux", "%C").split(sep).join("/");
}

// Everything below is interpolated into a remote shell command, so keep it to
// characters that cannot break out of the surrounding double quotes.
export const SAFE_SESSION_DIR = /^(?:\$HOME|\$\{HOME\}|~|[\w@%+.,:\/-])+$/;
export const SAFE_SESSION_SHELL = /^[\w./-]+$/;
export const SAFE_REMOTE = /^[\w.@%:+\[\]-]+$/;

function readGlobalConfigRaw(warnings: string[]): RawSshToolsConfig {
	if (!existsSync(SSH_TOOLS_CONFIG_PATH)) {
		return {};
	}
	try {
		const parsed: unknown = JSON.parse(readFileSync(SSH_TOOLS_CONFIG_PATH, "utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as RawSshToolsConfig;
		}
		warnings.push(`${SSH_TOOLS_CONFIG_PATH} must contain a JSON object; using defaults`);
	} catch (error) {
		warnings.push(
			`ignoring ${SSH_TOOLS_CONFIG_PATH}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return {};
}

/**
 * Picks the host entry matching `remote`: exact patterns beat prefix patterns
 * ("build*" also matches "build"), longer prefixes beat shorter ones, "*" is the
 * catch-all. Unknown or malformed keys surface as warnings instead of errors.
 */
function matchHostOverride(
	hosts: unknown,
	remote: string,
	warnings: string[],
): { pattern: string; config: RawSshToolsConfig } | undefined {
	if (hosts === undefined) {
		return undefined;
	}
	if (!hosts || typeof hosts !== "object" || Array.isArray(hosts)) {
		warnings.push("hosts must be an object of per-host overrides; ignoring it");
		return undefined;
	}
	let best: { pattern: string; config: RawSshToolsConfig } | undefined;
	let bestRank = -1;
	for (const [pattern, value] of Object.entries(hosts as Record<string, unknown>)) {
		if (!value || typeof value !== "object" || Array.isArray(value)) {
			warnings.push(`hosts.${pattern} must be an object; ignoring it`);
			continue;
		}
		for (const key of Object.keys(value as RawSshToolsConfig)) {
			if (!KNOWN_RAW_KEYS[key]) {
				warnings.push(`hosts.${pattern}.${key} is not a known option; ignoring it`);
			}
		}
		const matches =
			pattern === "*"
				? true
				: pattern.endsWith("*")
					? remote.startsWith(pattern.slice(0, -1))
					: pattern === remote;
		if (!matches) {
			continue;
		}
		// exact = always wins; longer prefix beats shorter; "*" ranks last.
		const rank = pattern === remote ? Number.MAX_SAFE_INTEGER : pattern === "*" ? 0 : pattern.length;
		if (rank > bestRank) {
			bestRank = rank;
			best = { pattern, config: value as RawSshToolsConfig };
		}
	}
	return best;
}

export function loadSshToolsConfig(env: NodeJS.ProcessEnv = process.env, remote?: string): SshToolsConfig {
	const warnings: string[] = [];
	return parseSshToolsConfig(readGlobalConfigRaw(warnings), env, remote, warnings);
}

/**
 * Resolves the effective config for one host. Precedence per key:
 * hosts override (when matched) > environment variable > top-level config > default.
 */
export function parseSshToolsConfig(
	raw: RawSshToolsConfig,
	env: NodeJS.ProcessEnv = process.env,
	remote?: string,
	warnings: string[] = [],
): SshToolsConfig {
	const hostMatch = remote ? matchHostOverride(raw.hosts, remote, warnings) : undefined;
	const hostRaw = hostMatch?.config;
	if (hostMatch) {
		warnings.push(`hosts.${hostMatch.pattern} override applied to ${remote}`);
	}
	// Typos at the top level would otherwise silently fall back to defaults.
	for (const key of Object.keys(raw)) {
		if (key !== "hosts" && !KNOWN_RAW_KEYS[key]) {
			warnings.push(`${key} is not a known option; ignoring it`);
		}
	}
	// Host-pinned keys ignore the environment entirely: a per-host choice is more
	// specific than a machine-wide export.
	const pinned = (key: string): boolean => hostRaw !== undefined && hostRaw[key] !== undefined;
	const merged: RawSshToolsConfig = { ...raw, ...hostRaw };

	const wslExe = join(env.SystemRoot ?? "C:\\Windows", "System32", "wsl.exe");
	const wslAvailable = process.platform === "win32" && existsSync(wslExe);
	const envTransport = pinned("transport") ? undefined : env.PI_SSH_TRANSPORT;
	const requested = String(envTransport ?? merged.transport ?? "auto").toLowerCase();

	let transport: TransportKind;
	if (requested === "wsl") {
		transport = "wsl";
	} else if (requested === "native") {
		transport = "native";
	} else if (requested === "wsl-session") {
		transport = "wsl-session";
	} else if (requested === "ssh-session" || requested === "session" || requested === "auto" || requested === "") {
		// auto: one long-lived ssh shell per host. One TCP connection for the whole
		// session, a few milliseconds per command, no Windows multiplexing needed.
		transport = "ssh-session";
	} else {
		transport = "ssh-session";
		warnings.push(`unknown transport "${requested}"; using ssh-session`);
	}
	if (transport === "wsl" || transport === "wsl-session") {
		if (!wslAvailable) {
			warnings.push("transport requires wsl.exe which was not found; using ssh-session");
			transport = "ssh-session";
		}
	}

	const resolvedTransport = transport;
	// ControlMaster needs a unix control socket. Windows OpenSSH cannot create one,
	// so multiplexing only works through the WSL ssh client or the session channel.
	const muxEnv = pinned("multiplex") ? undefined : env.PI_SSH_MUX;
	let multiplex = isSessionKind(transport) ? false : muxEnv === "0" ? false : Boolean(merged.multiplex ?? true);
	if (muxEnv === "1" && !isSessionKind(transport)) {
		multiplex = true;
	}
	if (multiplex && transport === "native" && process.platform === "win32") {
		multiplex = false;
		warnings.push(
			"native Windows OpenSSH has no ControlMaster support; multiplexing disabled (use transport=ssh-session or wsl)",
		);
	}

	const asNumber = (value: unknown, fallback: number): number => {
		const parsed = Number(value);
		return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
	};

	// sessionDir/sessionShell end up inside the remote bootstrap command; reject
	// anything that could break out of the double quotes (config is local, but a
	// malformed value must not turn into remote shell injection). Tilde is
	// normalized to $HOME first: inside double quotes POSIX shells would not
	// expand it, silently creating a literal "~" directory on the remote.
	const rawSessionDir = String(merged.sessionDir ?? "$HOME/.cache/pi-channel").replace(
		/^~(?=$|\/)/,
		"$HOME",
	);
	const rawSessionShell = String(merged.sessionShell ?? "bash");
	const sessionDir = SAFE_SESSION_DIR.test(rawSessionDir) ? rawSessionDir : "$HOME/.cache/pi-channel";
	const sessionShell = SAFE_SESSION_SHELL.test(rawSessionShell) ? rawSessionShell : "bash";
	if (sessionDir !== rawSessionDir) {
		warnings.push(`sessionDir ${JSON.stringify(rawSessionDir)} contains unsafe characters; using the default`);
	}
	if (sessionShell !== rawSessionShell) {
		warnings.push(`sessionShell ${JSON.stringify(rawSessionShell)} contains unsafe characters; using bash`);
	}

	return {
		transport: resolvedTransport,
		wslDistro: (pinned("wslDistro") ? merged.wslDistro : env.PI_SSH_WSL_DISTRO ?? merged.wslDistro) as
			| string
			| undefined,
		sshBinary: String(merged.sshBinary ?? "ssh"),
		multiplex,
		controlPath: String(
			pinned("controlPath")
				? merged.controlPath
				: env.PI_SSH_CONTROL_PATH ?? merged.controlPath ?? defaultControlPath(transport),
		),
		controlPersist: String(merged.controlPersist ?? "10m"),
		serverAliveInterval: asNumber(merged.serverAliveInterval, 30),
		serverAliveCountMax: asNumber(merged.serverAliveCountMax, 3),
		connectTimeout: asNumber(merged.connectTimeout, 10),
		batchMode: merged.batchMode === undefined ? true : Boolean(merged.batchMode),
		acceptNewHostKey: merged.acceptNewHostKey === undefined ? true : Boolean(merged.acceptNewHostKey),
		sessionDir,
		sessionShell,
		warnings,
	};
}

function transportPrefix(config: SshToolsConfig): string[] {
	if (config.transport !== "wsl" && config.transport !== "wsl-session") {
		return [];
	}
	return config.wslDistro ? ["-d", config.wslDistro, "--exec"] : ["--exec"];
}

function sshMuxArgs(config: SshToolsConfig): string[] {
	if (!config.multiplex) {
		return [];
	}
	return [
		"-o",
		"ControlMaster=auto",
		"-o",
		`ControlPath=${config.controlPath}`,
		"-o",
		`ControlPersist=${config.controlPersist}`,
		"-o",
		`ServerAliveInterval=${config.serverAliveInterval}`,
		"-o",
		`ServerAliveCountMax=${config.serverAliveCountMax}`,
	];
}

function sshCommonArgs(config: SshToolsConfig, passwordAuth = false): string[] {
	const args: string[] = [];
	if (config.connectTimeout > 0) {
		args.push("-o", `ConnectTimeout=${config.connectTimeout}`);
	}
	if (passwordAuth) {
		// Askpass answers over a pipe, never a TTY, so BatchMode must stay off.
		// One prompt per connection: a wrong password fails fast instead of
		// hammering the host (fail2ban) across automatic reconnects.
		args.push("-o", "NumberOfPasswordPrompts=1");
	} else if (config.batchMode) {
		args.push("-o", "BatchMode=yes");
	}
	if (config.acceptNewHostKey) {
		args.push("-o", "StrictHostKeyChecking=accept-new");
	} else {
		// Non-interactive sessions cannot answer the prompt, so be explicit: refuse
		// unknown hosts instead of silently trusting them.
		args.push("-o", "StrictHostKeyChecking=yes");
	}
	return args;
}

function sshKeepAliveArgs(config: SshToolsConfig): string[] {
	const args: string[] = [];
	if (config.serverAliveInterval > 0) {
		args.push("-o", `ServerAliveInterval=${config.serverAliveInterval}`);
	}
	if (config.serverAliveCountMax > 0) {
		args.push("-o", `ServerAliveCountMax=${config.serverAliveCountMax}`);
	}
	return args;
}

export function buildSshInvocation(
	remote: string,
	command: string,
	config: SshToolsConfig,
	passwordAuth = false,
): SshInvocation {
	const sshArgs = [...sshMuxArgs(config), ...sshCommonArgs(config, passwordAuth), remote, command];
	if (config.transport === "wsl") {
		return { program: "wsl.exe", args: [...transportPrefix(config), config.sshBinary, ...sshArgs] };
	}
	return { program: config.sshBinary, args: sshArgs };
}

export function buildSshControlInvocation(
	remote: string,
	op: "check" | "exit",
	config: SshToolsConfig,
): SshInvocation {
	const sshArgs = ["-O", op, "-o", `ControlPath=${config.controlPath}`, remote];
	if (config.transport === "wsl") {
		return { program: "wsl.exe", args: [...transportPrefix(config), config.sshBinary, ...sshArgs] };
	}
	return { program: config.sshBinary, args: sshArgs };
}

function buildTransportExecInvocation(argv: string[], config: SshToolsConfig): SshInvocation {
	if (config.transport === "wsl" || config.transport === "wsl-session") {
		return { program: "wsl.exe", args: [...transportPrefix(config), ...argv] };
	}
	return { program: argv[0], args: argv.slice(1) };
}

/**
 * Bootstraps the persistent channel: upload the loop script once, then replace the
 * ssh session with a shell loop that reads framed requests from stdin.
 *
 * `umask 077` keeps the script and the per-request temp files private on hosts
 * with other local users.
 *
 * `sessionShell` runs the loop and must be a POSIX shell. `--noprofile --norc`
 * are bash-only flags; other shells get none, or the bootstrap would die on an
 * unknown option. Commands themselves always run under bash (see CHANNEL_LOOP).
 */
export function buildSessionInvocation(
	remote: string,
	config: SshToolsConfig,
	passwordAuth = false,
): SshInvocation {
	const loopB64 = Buffer.from(CHANNEL_LOOP).toString("base64");
	const dir = config.sessionDir;
	const shellName = config.sessionShell.split("/").pop() ?? config.sessionShell;
	const shellFlags = shellName.startsWith("bash") ? " --noprofile --norc" : "";
	const remoteCommand =
		`umask 077; d="${dir}"; mkdir -p -- "$d"` +
		` && chmod 700 -- "$d"` +
		` && [ -O "$d" ]` +
		` && printf %s ${loopB64} | base64 -d > "$d/loop.sh"` +
		` && chmod 600 -- "$d/loop.sh"` +
		` && exec ${config.sessionShell}${shellFlags} "$d/loop.sh"`;
	const sshArgs = [
		"-T",
		...sshCommonArgs(config, passwordAuth),
		...sshKeepAliveArgs(config),
		remote,
		remoteCommand,
	];
	if (config.transport === "wsl-session") {
		return { program: "wsl.exe", args: [...transportPrefix(config), config.sshBinary, ...sshArgs] };
	}
	return { program: config.sshBinary, args: sshArgs };
}

export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function runSpawn(program: string, args: string[], options: TransportExecOptions = {}): Promise<ExecResult> {
	const { promise, resolve, reject } = Promise.withResolvers<ExecResult>();
	const child = spawn(program, args, {
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
		env: options.env ? { ...process.env, ...options.env } : undefined,
	});
	const stdoutChunks: Buffer[] = [];
	const stderrChunks: Buffer[] = [];
	let timedOut = false;
	const timer =
		typeof options.timeoutSeconds === "number" && options.timeoutSeconds > 0
			? setTimeout(() => {
					timedOut = true;
					child.kill();
				}, options.timeoutSeconds * 1000)
			: undefined;

	// An early ssh failure (bad host, refused connection) can destroy stdin
	// while a large payload is still being written; the 'close' handler rejects.
	child.stdin?.on("error", () => {});

	const cleanup = () => {
		clearTimeout(timer);
		if (options.signal) options.signal.removeEventListener("abort", onAbort);
	};

	const onAbort = () => {
		child.kill();
	};

	child.stdout.on("data", (data: Buffer) => {
		stdoutChunks.push(data);
		options.onStdoutData?.(data);
	});
	child.stderr.on("data", (data: Buffer) => {
		stderrChunks.push(data);
	});
	child.on("error", (error) => {
		cleanup();
		reject(error);
	});
	child.on("close", (exitCode) => {
		cleanup();
		if (options.signal?.aborted) {
			reject(new Error("aborted"));
			return;
		}
		if (timedOut) {
			reject(new Error(`timeout:${options.timeoutSeconds}`));
			return;
		}
		resolve({
			stdout: Buffer.concat(stdoutChunks),
			stderr: Buffer.concat(stderrChunks),
			exitCode,
		});
	});

	if (options.signal) {
		if (options.signal.aborted) {
			onAbort();
		} else {
			options.signal.addEventListener("abort", onAbort, { once: true });
		}
	}

	if (options.stdin !== undefined) {
		try {
			child.stdin.write(options.stdin);
		} catch {
			// stdin already destroyed; 'close' rejects with the ssh error
		}
	}
	child.stdin.end();
	return promise;
}

/** Rejects ssh targets that are parsed as command line options. */
export function assertSafeRemote(remote: string): void {
	if (remote.startsWith("-")) {
		throw new Error(`Refusing SSH target ${JSON.stringify(remote)}: it would be parsed as an ssh option.`);
	}
	if (!SAFE_REMOTE.test(remote)) {
		throw new Error(`Refusing SSH target ${JSON.stringify(remote)}: unsupported characters.`);
	}
}

/**
 * Installs the askpass helper inside the WSL filesystem and returns its path.
 *
 * The helper lands in a fresh `mktemp -d` directory (0700, owned by the WSL
 * user): a fixed, predictable path under sticky /tmp would let other local
 * users pre-create the file (or a symlink) and intercept the forwarded
 * password. One install per (distro, process); sessions re-use the returned
 * path until `removeWslAskpassHelpers` cleans up. Returns null on failure.
 */
const wslAskpassHelpers = new Map<string, { dir: string; helperPath: string; config: SshToolsConfig }>();
const WSL_HELPER_INSTALL_SCRIPT =
	'umask 077; d=$(mktemp -d /tmp/pi-ssh-askpass.XXXXXXXX) || exit 1; '
	+ 'cat > "$d/helper.sh" && chmod 700 "$d/helper.sh" && printf %s "$d/helper.sh"';
const WSL_HELPER_PATH_PATTERN = /^\/tmp\/pi-ssh-askpass\.[A-Za-z0-9]{1,32}\/helper\.sh$/;

export async function ensureWslAskpassHelper(config: SshToolsConfig): Promise<string | null> {
	if (config.transport !== "wsl" && config.transport !== "wsl-session") {
		return null;
	}
	const key = config.wslDistro ?? "";
	const existing = wslAskpassHelpers.get(key);
	if (existing) {
		return existing.helperPath;
	}
	const { program, args } = buildTransportExecInvocation(["sh", "-c", WSL_HELPER_INSTALL_SCRIPT], config);
	try {
		const { stdout, exitCode } = await runSpawn(program, args, {
			stdin: WSL_ASKPASS_HELPER_SCRIPT,
			timeoutSeconds: 15,
		});
		const helperPath = stdout.toString("utf8").trim();
		if (exitCode !== 0 || !WSL_HELPER_PATH_PATTERN.test(helperPath)) {
			return null;
		}
		wslAskpassHelpers.set(key, {
			dir: helperPath.slice(0, helperPath.lastIndexOf("/")),
			helperPath,
			config,
		});
		return helperPath;
	} catch {
		return null;
	}
}

/**
 * Removes every WSL askpass helper installed by this process (best effort).
 * Called on session shutdown so the mechanism does not stay armed forever.
 */
export async function removeWslAskpassHelpers(): Promise<void> {
	const installs = [...wslAskpassHelpers.values()];
	wslAskpassHelpers.clear();
	for (const install of installs) {
		try {
			const { program, args } = buildTransportExecInvocation(
				["sh", "-c", 'rm -rf -- "$1"', "sh", install.dir],
				install.config,
			);
			await runSpawn(program, args, { timeoutSeconds: 15 });
		} catch {
			// best effort
		}
	}
}

/** Builds the wsl.exe spawn env that forwards the password via WSLENV. */
export function buildWslAskpassEnv(password: string, helperPath: string): NodeJS.ProcessEnv {
	return buildWslPasswordSpawnEnv(password, helperPath);
}

async function ensureControlDir(config: SshToolsConfig): Promise<void> {
	if (!config.multiplex) {
		return;
	}
	const raw = config.controlPath;
	const cut = Math.max(raw.lastIndexOf("/"), raw.lastIndexOf("\\"));
	if (cut <= 0) {
		return;
	}
	const dir = raw.slice(0, cut).replace(/%[A-Za-z%]/g, "");
	if (!dir) {
		return;
	}
	// Control sockets are trusted by the client, so the directory must not be
	// reachable by other local users.
	const script = 'umask 077; mkdir -p -- "$1" && chmod 700 -- "$1" && [ -O "$1" ]';
	const { program, args } = buildTransportExecInvocation(["sh", "-c", script, "sh", dir], config);
	const { exitCode, stderr } = await runSpawn(program, args);
	if (exitCode !== 0) {
		throw new Error(`could not prepare ControlPath directory ${dir}: ${stderr.toString("utf8").trim()}`);
	}
}

async function sshMasterStatus(
	remote: string,
	config: SshToolsConfig,
): Promise<{ alive: boolean; detail: string }> {
	if (!config.multiplex) {
		return { alive: false, detail: "multiplexing disabled" };
	}
	try {
		const { program, args } = buildSshControlInvocation(remote, "check", config);
		const { stdout, stderr, exitCode } = await runSpawn(program, args);
		const detail = (stderr.toString("utf8") || stdout.toString("utf8")).trim().split("\n")[0] ?? "";
		return { alive: exitCode === 0, detail };
	} catch (error) {
		return { alive: false, detail: error instanceof Error ? error.message : String(error) };
	}
}

async function sshStopMaster(remote: string, config: SshToolsConfig): Promise<void> {
	if (!config.multiplex) {
		return;
	}
	try {
		const { program, args } = buildSshControlInvocation(remote, "exit", config);
		await runSpawn(program, args);
	} catch {
		// best effort: the socket is already gone in most failure modes
	}
}

/**
 * One connection strategy for one SSH session. Everything the rest of the
 * extension needs to know about a transport is expressed here, so no call site
 * branches on transport kind.
 */
export interface Transport {
	readonly kind: TransportKind;
	readonly isSession: boolean;
	readonly multiplex: boolean;
	/** Short display name, e.g. "ssh-session" or "wsl:Ubuntu-24.04". */
	label(): string;
	/** Human description of the connection state. */
	connectionLine(): string;
	/** Status-bar suffix, e.g. " [sess]" or "". */
	statusMarker(): string;
	/** One-time setup before the first command (mux: create the control dir). */
	prepare(): Promise<void>;
	/** Extra diagnostics for /ssh status. */
	statusDetail(remote: string): Promise<string>;
	/** Note injected into the agent system prompt. */
	promptNote(): string;
	exec(remote: string, command: string, options?: TransportExecOptions): Promise<ExecResult>;
	/** Release the connection. Returns a human description or null. */
	dispose(remote: string): Promise<string | null>;
}

/**
 * One long-lived ssh shell per session; commands ride the framed channel.
 * Works identically over native ssh and the WSL ssh client.
 */
export class SessionTransport implements Transport {
	readonly kind: Extract<TransportKind, "ssh-session" | "wsl-session">;
	readonly isSession = true;
	readonly multiplex = false;
	private channel: PersistChannel | null = null;
	private channelRemote: string | null = null;
	/** Remote whose current channel was spawned with askpass env armed. */
	private armedRemote: string | null = null;
	private lastError: string | null = null;
	private connectionsTotal = 0;
	private failures = 0;
	private retryNotBefore = 0;
	private lastActivity = Date.now();
	private heartbeatTimer: NodeJS.Timeout | null = null;
	private probing = false;

	constructor(
		private readonly config: SshToolsConfig,
		private readonly options?: SessionTransportOptions,
	) {
		this.kind = config.transport as SessionTransport["kind"];
	}

	/** SSH connections this session opened in total, across reconnects. */
	get connections(): number {
		return this.connectionsTotal;
	}

	label(): string {
		if (this.kind === "wsl-session") {
			return this.config.wslDistro ? `wsl-session:${this.config.wslDistro}` : "wsl-session";
		}
		return "ssh-session";
	}

	connectionLine(): string {
		if (!this.channel) {
			return "session channel not started";
		}
		const state = this.channel.alive ? "alive" : "down";
		const detail = this.lastError && !this.channel.alive ? ` (${this.lastError})` : "";
		return `session channel ${state}, ${this.channel.connections} connection(s)${detail}`;
	}

	statusMarker(): string {
		return this.channel?.alive ? " [sess]" : " [sess-]";
	}

	async prepare(): Promise<void> {}

	async statusDetail(): Promise<string> {
		return this.lastError ? `last channel stderr: ${this.lastError}` : "";
	}

	promptNote(): string {
		return "Commands run inside one long-lived SSH session; do not start a plain `ssh` from ssh_bash to reach this host, it would open a second connection.";
	}

	async exec(remote: string, command: string, options: TransportExecOptions = {}): Promise<ExecResult> {
		if (!this.isChannelAlive(remote) && Date.now() < this.retryNotBefore) {
			throw new Error(
				`SSH session to ${remote} is reconnecting (last error: ${this.lastError ?? "unknown"}); retry in ${Math.ceil((this.retryNotBefore - Date.now()) / 1000)}s`,
			);
		}
		try {
			const result = await this.execOnce(remote, command, options);
			this.failures = 0;
			this.retryNotBefore = 0;
			return result;
		} catch (error) {
			// A password-armed channel that died with ssh's auth-denied signature
			// means the stored password is stale — drop it so the next connect
			// prompts again (covers background reconnects, not just /ssh).
			const message = error instanceof Error ? error.message : String(error);
			if (this.armedRemote === remote && /Permission denied/.test(message)) {
				noteAskpassAuthDenied(remote);
				this.armedRemote = null;
			}
			// A channel that died between requests (its close event may still be
			// in flight) fails the command before it ever ran: replacing the
			// channel and retrying once cannot duplicate side effects.
			if (
				(error as ExecError).commandMayHaveRun === false &&
				!this.isChannelAlive(remote) &&
				Date.now() >= this.retryNotBefore
			) {
				try {
					const result = await this.execOnce(remote, command, options);
					this.failures = 0;
					this.retryNotBefore = 0;
					return result;
				} catch (retryError) {
					// The replacement channel died too: arm the backoff.
					if (!this.isChannelAlive(remote)) {
						this.noteFailure();
					}
					throw retryError;
				}
			}
			// Timeout/abort keep the channel alive, so only a dead channel counts
			// as a connection failure and arms the reconnect backoff.
			if (!this.isChannelAlive(remote)) {
				this.noteFailure();
			}
			throw error;
		} finally {
			this.lastActivity = Date.now();
			this.scheduleHeartbeat(remote);
		}
	}

	private async execOnce(
		remote: string,
		command: string,
		options: TransportExecOptions,
	): Promise<ExecResult> {
		const channel = await this.ensureChannel(remote);
		return channel.exec(command, options);
	}

	async dispose(): Promise<string | null> {
		const hadChannel = this.channel !== null;
		this.clearHeartbeat();
		this.channel?.close();
		this.channel = null;
		this.channelRemote = null;
		this.armedRemote = null;
		return hadChannel ? "ssh session closed" : null;
	}

	private noteFailure(): void {
		this.failures += 1;
		this.retryNotBefore = Date.now() + Math.min(1000 * 2 ** Math.min(this.failures, 6), RECONNECT_BACKOFF_CAP_MS);
	}

	private isChannelAlive(remote: string): boolean {
		return this.channel !== null && this.channelRemote === remote && this.channel.alive;
	}

	private async ensureChannel(remote: string): Promise<PersistChannel> {
		if (this.isChannelAlive(remote)) {
			return this.channel!;
		}
		this.channel?.close();
		// Password authentication arms per spawn: the provider decides (no
		// UI/cache → undefined → BatchMode behavior unchanged). Its result never
		// enters logs or args.
		const askpassEnv = await resolveAskpassEnv(remote, this.config);
		this.armedRemote = askpassEnv !== undefined ? remote : null;
		const passwordAuth = askpassEnv !== undefined;
		const invocation =
			this.options?.invocation?.(remote, this.config, passwordAuth) ??
			buildSessionInvocation(remote, this.config, passwordAuth);
		this.channel = new PersistChannel(
			{ program: invocation.program, args: invocation.args, label: remote, env: askpassEnv },
			(line) => {
				this.lastError = line;
			},
		);
		this.channelRemote = remote;
		this.connectionsTotal += 1;
		return this.channel;
	}

	/**
	 * Sends a no-op probe when the session has been idle for
	 * `serverAliveInterval` seconds, so a dead channel is noticed early instead
	 * of surprising the next command. 0 disables it. Probes ride the command
	 * queue and cannot interleave. `options.onHealth` (optional) is called after
	 * each probe for status UI refreshes.
	 */
	private scheduleHeartbeat(remote: string): void {
		if (this.heartbeatTimer || this.disposedGuard() || this.config.serverAliveInterval <= 0) {
			return;
		}
		this.heartbeatTimer = setTimeout(() => {
			this.heartbeatTimer = null;
			void this.heartbeat(remote);
		}, this.config.serverAliveInterval * 1000);
	}

	private clearHeartbeat(): void {
		if (this.heartbeatTimer) {
			clearTimeout(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
	}

	private async heartbeat(remote: string): Promise<void> {
		if (this.probing || this.disposedGuard()) {
			return;
		}
		const intervalMs = this.config.serverAliveInterval * 1000;
		if (Date.now() - this.lastActivity < intervalMs || !this.isChannelAlive(remote)) {
			// Recent activity or nothing to probe; rearm.
			this.scheduleHeartbeat(remote);
			return;
		}
		this.probing = true;
		try {
			// A bounded probe: a TCP black hole must not wedge the heartbeat chain
			// (probing would stay true and all later probes would be skipped).
			const probeTimeout = Math.max(5, Math.ceil(this.config.serverAliveInterval / 2));
			await this.exec(remote, ":", { timeoutSeconds: probeTimeout });
		} catch {
			// Probe failure already armed the reconnect backoff.
		} finally {
			this.probing = false;
			this.options?.onHealth?.();
			this.scheduleHeartbeat(remote);
		}
	}

	private disposedGuard(): boolean {
		return this.channel === null && this.channelRemote === null;
	}
}

/**
 * One new ssh process per command, optionally sharing a ControlMaster socket.
 * The master is only assumed alive after a successful check; the socket dies
 * silently otherwise and ssh re-establishes it on the next call.
 */
export class MuxTransport implements Transport {
	readonly kind: Extract<TransportKind, "native" | "wsl">;
	readonly isSession = false;
	readonly multiplex: boolean;
	private masterAlive = false;
	private statusDetailSeq = 0;
	private failures = 0;
	private retryNotBefore = 0;
	private lastError: string | null = null;

	constructor(private readonly config: SshToolsConfig) {
		this.kind = config.transport as MuxTransport["kind"];
		this.multiplex = config.multiplex;
	}

	label(): string {
		if (this.kind === "wsl") {
			return this.config.wslDistro ? `wsl:${this.config.wslDistro}` : "wsl";
		}
		return "native ssh";
	}

	connectionLine(): string {
		if (!this.multiplex) {
			return "one new SSH connection per call";
		}
		return this.masterAlive
			? `mux master alive (${this.config.controlPath})`
			: `mux armed, no master yet (${this.config.controlPath})`;
	}

	statusMarker(): string {
		if (!this.multiplex) {
			return "";
		}
		return this.masterAlive ? " [mux]" : " [mux-]";
	}

	async prepare(): Promise<void> {
		await ensureControlDir(this.config);
	}

	async statusDetail(remote: string): Promise<string> {
		if (!this.multiplex) {
			return "";
		}
		// Concurrent checks (activation prime + /ssh status) resolve out of order;
		// only the newest result may update the master flag.
		const token = ++this.statusDetailSeq;
		const state = await sshMasterStatus(remote, this.config);
		if (token === this.statusDetailSeq) {
			this.masterAlive = state.alive;
		}
		return `ControlPath=${this.config.controlPath} ControlPersist=${this.config.controlPersist}${
			state.detail ? ` - ssh: ${state.detail}` : ""
		}`;
	}

	promptNote(): string {
		if (this.multiplex) {
			return "Commands reuse one multiplexed SSH connection to the host; do not run plain `ssh` via ssh_bash to reach this host, it would open a second connection.";
		}
		return "Every command opens a new SSH connection to the host.";
	}

	async exec(remote: string, command: string, options: TransportExecOptions = {}): Promise<ExecResult> {
		if (Date.now() < this.retryNotBefore) {
			throw new Error(
				`SSH transport to ${remote} is reconnecting (last error: ${this.lastError ?? "unknown"}); retry in ${Math.ceil((this.retryNotBefore - Date.now()) / 1000)}s`,
			);
		}
		// A live mux master already carries the authentication: arming askpass
		// (and re-installing the WSL helper) per command is pointless there.
		const needsAuth = !(this.multiplex && this.masterAlive);
		const askpassEnv = needsAuth ? await resolveAskpassEnv(remote, this.config) : undefined;
		const { program, args } = buildSshInvocation(remote, command, this.config, askpassEnv !== undefined);
		try {
			const result = await runSpawn(program, args, { ...options, env: askpassEnv ?? options.env });
			// ssh reports its own failures (auth, unreachable, refused) with 255 —
			// always accompanied by a stderr diagnostic. A silent exit 255 is a
			// remote command's own choice, not a connection failure.
			if (result.exitCode === 255 && result.stderr.length > 0) {
				this.lastError = result.stderr.toString("utf8").trim().split("\n")[0] || "ssh exit 255";
				if (askpassEnv !== undefined && /Permission denied/.test(result.stderr.toString("utf8"))) {
					noteAskpassAuthDenied(remote);
				}
				this.noteFailure();
			} else {
				this.failures = 0;
				this.retryNotBefore = 0;
				// A successful command proves the master exists: either it was
				// already alive or this call created it.
				if (this.multiplex && result.exitCode === 0) {
					this.masterAlive = true;
				}
			}
			return result;
		} catch (error) {
			// timeout/abort mean the host was reachable; anything else (spawn
			// failure, channel death) counts as a connection failure.
			const message = error instanceof Error ? error.message : String(error);
			if (!/^(timeout|aborted)/.test(message)) {
				this.lastError = message.split("\n")[0];
				this.noteFailure();
			}
			throw error;
		}
	}

	private noteFailure(): void {
		this.failures += 1;
		this.retryNotBefore = Date.now() + Math.min(1000 * 2 ** Math.min(this.failures, 6), RECONNECT_BACKOFF_CAP_MS);
	}

	async dispose(remote: string): Promise<string | null> {
		if (!this.multiplex) {
			return null;
		}
		await sshStopMaster(remote, this.config);
		this.masterAlive = false;
		return "master connection closed";
	}

	/** Record the result of an external master check (e.g. after activation). */
	setMasterAlive(alive: boolean): void {
		this.masterAlive = alive;
	}
}

export function createTransport(config: SshToolsConfig, options?: SessionTransportOptions): Transport {
	return isSessionKind(config.transport)
		? new SessionTransport(config, options)
		: new MuxTransport(config);
}

export type SessionTransportOptions = {
	/** Test seam: override the bootstrap invocation (defaults to buildSessionInvocation). */
	invocation?: (remote: string, config: SshToolsConfig, passwordAuth: boolean) => SshInvocation;
	/** Called after health probes and state changes, for status UI refreshes. */
	onHealth?: () => void;
};

const RECONNECT_BACKOFF_CAP_MS = 30000;
