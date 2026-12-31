import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, isAbsolute, join, posix, relative, sep } from "node:path";
import { spawn } from "node:child_process";
import { Type } from "typebox";
import {
	assertSafeRemote,
	buildWslAskpassEnv,
	createTransport,
	ensureWslAskpassHelper,
	loadSshToolsConfig,
	removeWslAskpassHelpers,
	setAskpassAuthDeniedHandler,
	setAskpassEnvProvider,
	shellQuote,
	type AskpassEnvProvider,
} from "./transport.ts";
import { AskpassBroker } from "./askpass.ts";
import {
	SshSessionManager,
	defaultSessionDeps,
	type SessionDeps,
	type SshProfile,
	type SshSession,
} from "./session.ts";
import {
	type BashOperations,
	createBashToolDefinition,
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type EditOperations,
	type ExtensionAPI,
	type ExtensionContext,
	type ReadOperations,
	type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { Box, Container, Input, Spacer, Text } from "@earendil-works/pi-tui";

// Public API re-exports: scripts and tests consume these through the extension module.
export {
	assertSafeRemote,
	buildSshControlInvocation,
	buildSessionInvocation,
	buildSshInvocation,
	buildWslAskpassEnv,
	createTransport,
	ensureWslAskpassHelper,
	isSessionKind,
	isSessionTransport,
	loadSshToolsConfig,
	MuxTransport,
	parseSshToolsConfig,
	removeWslAskpassHelpers,
	SessionTransport,
	setAskpassAuthDeniedHandler,
	setAskpassEnvProvider,
	type AskpassAuthDeniedHandler,
	type AskpassEnvProvider,
} from "./transport.ts";
export {
	AskpassBroker,
	ASKPASS_RUNNER_WINDOWS,
	buildAskpassSpawnEnv,
	buildWslPasswordSpawnEnv,
	isPasswordStylePrompt,
	PasswordStore,
	parsePasswordPrompt,
	WSL_ASKPASS_HELPER_SCRIPT,
} from "./askpass.ts";
export { defaultSessionDeps, SshSession, SshSessionManager } from "./session.ts";
export type {
	ExecResult,
	SessionDeps,
	SshProfile,
	SshToolsConfig,
	Transport,
	TransportExecOptions,
	TransportKind,
} from "./transport.ts";

const SSH_STATUS_KEY = "ssh-tools";
const SSH_CONFIG_PATH = join(homedir(), ".ssh", "config");

/** ssh's auth-failure marker; the only signal that a stored password is stale. */
const AUTH_DENIED = /Permission denied/;

/**
 * Strips terminal escape sequences and control characters from server-derived
 * text (stderr diagnostics, banners, remote cwd) before it reaches TUI
 * notifications. The prompt side of askpass has its own charset allowlist;
 * this is the denylist counterpart for free-form diagnostics.
 */
function sanitizeRemoteText(text: string): string {
	return text
		// CSI/OSC/2-char C1 escape sequences
		.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g, "")
		// remaining C0 controls except newline and tab
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

type PasswordUiContext = {
	hasUI?: boolean;
	ui: {
		confirm?: (title: string, message: string, opts?: { blockedKind?: string }) => Promise<boolean>;
		custom?: (
			factory: (
				tui: { requestRender(force?: boolean): void },
				theme: { fg(color: string, text: string): string; bg(color: string, text: string): string },
				keybindings: { matches(data: string, keybinding: string): boolean },
				done: (result: string | undefined) => void,
			) => unknown,
			options?: { overlay?: boolean; blocked?: { kind: string; message: string } },
		) => Promise<string | undefined>;
	};
};

/**
 * Input with the typed characters rendered as asterisks. The mask preserves
 * the value's length, so Input's own cursor and horizontal-scroll math stay
 * exact; getValue() still returns the real characters.
 */
class MaskedInput extends Input {
	render(width: number): readonly string[] {
		// Input keeps value/cursor private; at runtime they are plain fields and
		// the swap is scoped to this render call.
		const internal = this as unknown as { value: string; cursor: number };
		const realValue = internal.value;
		const realCursor = internal.cursor;
		internal.value = "*".repeat(realValue.length);
		try {
			return super.render(width);
		} finally {
			internal.value = realValue;
			internal.cursor = realCursor;
		}
	}
}

/**
 * Native-style password dialog, mirroring pi's own ExtensionInputComponent:
 * a Container whose `focused` setter propagates focus into the inner Input
 * (without it the TUI focus never reaches the text field), wrapped in a Box
 * so the dialog has the pending background color like task tools.
 */
class PasswordDialog extends Container {
	private readonly input: Input;
	private readonly theme: { fg(color: string, text: string): string; bg(color: string, text: string): string };
	private readonly title: string;
	private _focused = false;
	keybindings: { matches(data: string, keybinding: string): boolean } | undefined;
	onDone: (value: string | undefined) => void = () => {};

	constructor(
		title: string,
		theme: { fg(color: string, text: string): string; bg(color: string, text: string): string },
	) {
		super();
		this.title = title;
		this.theme = theme;
		this.input = new MaskedInput({ placeholder: "password" });
		const box = new Box(1, 1, (text) => theme.bg("toolPendingBg", text));
		box.addChild(new Text(theme.fg("accent", title), 0, 0));
		box.addChild(new Spacer(1));
		box.addChild(this.input);
		this.addChild(box);
	}

	/** Called by the overlay host when this component gets keyboard focus. */
	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	private submit(): void {
		const value = this.input.getValue();
		if (value.length > 0) {
			this.onDone(value);
		}
	}

	handleInput(data: string): void {
		const kb = this.keybindings;
		if (kb?.matches(data, "tui.select.confirm") || data === "\r" || data === "\n") {
			this.submit();
			return;
		}
		if (kb?.matches(data, "tui.select.cancel") || data === "\x1b" || data === "\x03") {
			this.onDone(undefined);
			return;
		}
		this.input.handleInput(data);
	}
}

/**
 * Masked password prompt built on ctx.ui.custom with native dialog structure
 * (see PasswordDialog). Empty input + Enter does not submit; Esc/Ctrl+C cancel.
 */
async function promptPasswordMasked(
	uiCtx: PasswordUiContext,
	title: string,
): Promise<string | undefined> {
	const custom = uiCtx.ui.custom;
	if (!custom) {
		return undefined;
	}
	return custom(
		(_tui, theme, keybindings, done) => {
			const dialog = new PasswordDialog(title, theme);
			dialog.keybindings = keybindings;
			dialog.onDone = done;
			return dialog;
		},
		{ overlay: true, blocked: { kind: "question", message: title } },
	);
}

function passwordPromptTitle(remote: string, user?: string, host?: string): string {
	const target = user && host ? `${user}@${host}` : host ?? user ?? remote;
	return `SSH password — ${target}`;
}

/** Hosts whose first-trust confirmation was already answered this session. */
const firstTrustConfirmed = new Set<string>();

/**
 * True when the host key is already in ~/.ssh/known_hosts (exact-hostname
 * check via ssh-keygen -F). Fail-open: a missing or failing ssh-keygen must
 * not lock the user out of password auth.
 */
async function isHostKeyKnown(host: string): Promise<boolean> {
	try {
		const result = await execFileP("ssh-keygen", ["-F", host], { timeout: 8000 });
		return result.exitCode === 0 && /found/i.test(result.stdout);
	} catch {
		return true;
	}
}

function execFileP(
	file: string,
	args: string[],
	opts: { timeout: number },
): Promise<{ exitCode: number | null; stdout: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		const chunks: Buffer[] = [];
		const timer = setTimeout(() => child.kill(), opts.timeout);
		child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (exitCode) => {
			clearTimeout(timer);
			resolve({ exitCode, stdout: Buffer.concat(chunks).toString("utf8") });
		});
	});
}

function normalizeRemoteDir(path: string): string {
	return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

function remoteRelativePath(path: string, remoteCwd: string): string {
	const normalizedCwd = normalizeRemoteDir(remoteCwd);
	const prefix = normalizedCwd === "/" ? "/" : `${normalizedCwd}/`;
	if (path === normalizedCwd) {
		return ".";
	}
	if (!path.startsWith(prefix)) {
		throw new Error(
			`Remote path ${path} is outside the active SSH working directory ${remoteCwd}. Use a relative path or switch SSH mode to that directory.`,
		);
	}
	return path.slice(prefix.length);
}

function toLocalEditPath(path: string, remoteCwd: string): string {
	if (path.startsWith("~/")) {
		throw new Error("ssh_edit does not expand ~ paths. Use a path relative to the SSH working directory instead.");
	}
	if (isAbsolute(path)) {
		return remoteRelativePath(path, remoteCwd);
	}
	return path;
}

function toRemotePath(path: string, localCwd: string, remoteCwd: string): string {
	const relativePath = relative(localCwd, path).split(sep).join("/");
	if (relativePath.startsWith("../") || relativePath === "..") {
		throw new Error(`Resolved edit path ${path} escaped the local SSH edit workspace.`);
	}
	if (!relativePath || relativePath === ".") {
		return remoteCwd;
	}
	const normalized = normalizeRemoteDir(remoteCwd);
	return `${normalized === "/" ? "" : normalized}/${relativePath}`;
}

function withCwd<T>(ctx: T, cwd: string): T {
	if (ctx === undefined || ctx === null || typeof ctx !== "object") {
		return ctx;
	}
	const copy = Object.defineProperties({}, Object.getOwnPropertyDescriptors(ctx));
	delete (copy as Record<string, unknown>).cwd;
	Object.defineProperty(copy, "cwd", { value: cwd, enumerable: true, configurable: true, writable: true });
	return copy;
}

function parseSshConfigProfiles(): SshProfile[] {
	if (!existsSync(SSH_CONFIG_PATH)) {
		return [];
	}

	const text = readFileSync(SSH_CONFIG_PATH, "utf8");
	const profiles = new Map<string, SshProfile>();

	for (const rawLine of text.split("\n")) {
		const withoutComment = rawLine.replace(/\s+#.*$/, "").trim();
		if (!withoutComment) continue;

		const match = withoutComment.match(/^Host\s+(.+)$/i);
		if (!match) continue;

		const aliases = match[1]
			.split(/\s+/)
			.map((alias) => alias.trim())
			.filter(Boolean)
			.filter((alias) => !alias.includes("*") && !alias.includes("?") && !alias.startsWith("!"));

		for (const alias of aliases) {
			if (!profiles.has(alias)) {
				profiles.set(alias, { name: alias, remote: alias });
			}
		}
	}

	return Array.from(profiles.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function normalizeTargetArg(arg: string, profiles: SshProfile[]): SshProfile {
	const trimmed = arg.trim();
	const matchedProfile = profiles.find((profile) => profile.name === trimmed);
	if (matchedProfile) {
		return matchedProfile;
	}

	// Bracketed IPv6 literals: [::1] or [::1]:/remote/dir. The remote keeps the
	// brackets because that is the ssh command-line spelling.
	const bracketed = trimmed.match(/^(?<host>\[[^\]]+\])(?::(?<dir>\/.*))?$/);
	if (bracketed) {
		return { name: trimmed, remote: bracketed.groups.host, cwd: bracketed.groups.dir };
	}

	const separatorIndex = trimmed.indexOf(":");
	if (separatorIndex > 0) {
		return {
			name: trimmed,
			remote: trimmed.slice(0, separatorIndex),
			cwd: trimmed.slice(separatorIndex + 1),
		};
	}

	return { name: trimmed, remote: trimmed, cwd: undefined };
}

function inferImageMimeType(path: string): string | null {
	switch (extname(path).toLowerCase()) {
		case ".jpg":
		case ".jpeg":
			return "image/jpeg";
		case ".png":
			return "image/png";
		case ".gif":
			return "image/gif";
		case ".webp":
			return "image/webp";
		default:
			return null;
	}
}

async function resolveRemoteFilePath(path: string, session: SshSession): Promise<string> {
	// Built-in file tools resolve paths with the client's native node:path. On
	// Windows that produces D:\\mnt\\... for a POSIX path. Resolve the original
	// argument here and bind SSH operations to it instead of that local path.
	const input = path.startsWith("@") ? path.slice(1) : path;
	if (/^(?:[a-z]:[\\/]|\\\\)/i.test(input)) {
		throw new Error("SSH file paths must be remote POSIX paths, not Windows paths.");
	}
	if (input === "~" || input.startsWith("~/")) {
		const remoteHome = (await session.ok('printf \'%s\\n\' "$HOME"')).toString("utf8").trim();
		if (!posix.isAbsolute(remoteHome)) {
			throw new Error("Could not resolve the remote home directory.");
		}
		return posix.resolve(remoteHome, input === "~" ? "." : input.slice(2));
	}
	return posix.resolve(session.remoteCwd, input);
}

function createRemoteReadOps(session: SshSession, remotePath: string): ReadOperations {
	return {
		readFile: () => session.ok(`cat ${shellQuote(remotePath)}`),
		access: () =>
			session
				.ok(
					`test -r ${shellQuote(remotePath)} || { printf '%s\\n' ${shellQuote(`Remote file not readable: ${remotePath}`)} >&2; exit 1; }`,
				)
				.then(() => {}),
		detectImageMimeType: async () => inferImageMimeType(remotePath),
	};
}

function createRemoteWriteOps(session: SshSession, remotePath: string): WriteOperations {
	return {
		writeFile: async (_absolutePath, content) => {
			await session.ok(`cat > ${shellQuote(remotePath)}`, { stdin: content });
		},
		mkdir: () => session.ok(`mkdir -p ${shellQuote(posix.dirname(remotePath))}`).then(() => {}),
	};
}

function createRemoteEditOps(session: SshSession, localCwd: string): EditOperations {
	const remotePath = (path: string) => toRemotePath(path, localCwd, session.remoteCwd);
	return {
		readFile: (absolutePath) => session.ok(`cat ${shellQuote(remotePath(absolutePath))}`),
		writeFile: async (absolutePath, content) => {
			await session.ok(`cat > ${shellQuote(remotePath(absolutePath))}`, { stdin: content });
		},
		access: (absolutePath) => {
			const path = remotePath(absolutePath);
			return session.ok(`test -r ${shellQuote(path)} && test -w ${shellQuote(path)}`).then(() => {});
		},
	};
}

function createRemoteBashOps(session: SshSession): BashOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout }) => {
			const script = `cd ${shellQuote(cwd)}\n${command}\n`;
			// 2>&1 keeps stderr in the live output stream; the session channel has
			// no separate stderr stream, and upstream merged both into onData too.
			const { exitCode } = await session.exec("exec bash -se 2>&1", {
				stdin: script,
				signal,
				timeoutSeconds: timeout,
				onStdoutData: onData,
			});
			return { exitCode };
		},
	};
}

export default function sshToolsExtension(pi: ExtensionAPI, deps: SessionDeps = defaultSessionDeps) {
	const manager = new SshSessionManager(deps);

	// Latest UI-capable context; the askpass broker prompts through it. Updated
	// at every command/tool entry point below.
	let uiCtx: PasswordUiContext | null = null;
	const noteUiCtx = (ctx: unknown): void => {
		if (ctx && typeof ctx === "object" && (ctx as PasswordUiContext).ui) {
			uiCtx = ctx as PasswordUiContext;
		}
	};

	// Password login: credentials live in this broker's memory only. The pipe
	// transports (POSIX/Windows native) answer askpass requests over a local
	// named-pipe/unix-socket HTTP endpoint; WSL forwards via WSLENV instead.
	const broker = new AskpassBroker({
		canPrompt: () => uiCtx !== null && uiCtx.hasUI !== false && typeof uiCtx.ui?.custom === "function",
		prompt: async ({ remote, user, host }) => {
			if (!uiCtx) {
				return undefined;
			}
			// First connection to a host auto-trusts its key (accept-new); with a
			// password on the line that is worth one explicit confirmation. The
			// hostname comes from ssh's own prompt, so this matches known_hosts
			// exactly (WSL has no prompt text and keeps the old behavior).
			if (host && !firstTrustConfirmed.has(host) && !(await isHostKeyKnown(host))) {
				const ok = await uiCtx.ui.confirm?.(
					`First connection to ${host}`,
					"Its host key is not in known_hosts and will be trusted (accept-new). Continue with password authentication?",
				);
				if (!ok) {
					return undefined;
				}
				firstTrustConfirmed.add(host);
			}
			return promptPasswordMasked(uiCtx, passwordPromptTitle(remote, user, host));
		},
	});
	const askpassProvider: AskpassEnvProvider = async (remote, config) => {
		if (config.transport === "wsl-session") {
			const password = broker.wslPassword(remote);
			if (password === null) {
				return undefined;
			}
			const helperPath = await ensureWslAskpassHelper(config);
			if (!helperPath) {
				return undefined;
			}
			return buildWslAskpassEnv(password, helperPath);
		}
		return (await broker.pipeSpawnEnv(remote)) ?? undefined;
	};
	setAskpassEnvProvider(askpassProvider);
	// Background reconnects never pass through the /ssh flow: drop the stored
	// password here so the next connect prompts again instead of failing forever.
	setAskpassAuthDeniedHandler((remote) => {
		if (broker.has(remote)) {
			broker.clear(remote);
		}
	});

	/** Asks for a password once and stores it for this remote. */
	const capturePassword = async (remote: string): Promise<boolean> => {
		const password = await broker.promptOnce(remote);
		if (password === undefined) {
			return false;
		}
		broker.passwords.set(remote, password);
		return true;
	};

	const readBase = createReadToolDefinition("/");
	const writeBase = createWriteToolDefinition("/");
	const editBase = createEditToolDefinition("/");
	const bashBase = createBashToolDefinition("/");

	const requireActiveSession = (): SshSession => {
		const session = manager.active;
		if (!session) {
			throw new Error("SSH mode is off. Call ssh_connect with a host from ~/.ssh/config, or ask the user to run /ssh <host>.");
		}
		return session;
	};

	const updateStatus = (ctx: ExtensionContext) => {
		const sessions = manager.list();
		if (sessions.length === 0) {
			ctx.ui.setStatus(SSH_STATUS_KEY, undefined);
			return;
		}
		// Plain id:/cwd entries in the gate/proxy status style; color carries the
		// state: active session in accent, idle ones dimmed.
		const parts = sessions.map((session) => {
			const text = `${session.id}:${session.remoteCwd}`;
			return session === manager.active
				? ctx.ui.theme.fg("accent", text)
				: ctx.ui.theme.fg("dim", text);
		});
		ctx.ui.setStatus(SSH_STATUS_KEY, parts.join(" | "));
	};

	/** Opens the host (or refreshes the open session), then makes it active. */
	const openOrSwitch = async (
		profile: SshProfile,
		ctx: ExtensionContext,
		options: { force?: boolean; isRetry?: boolean } = {},
	): Promise<void> => {
		noteUiCtx(ctx);
		const existing = manager.find(profile.remote) ?? manager.find(profile.name);
		try {
			// A plain /ssh <open-host> only switches; connections are the expensive
			// resource. /ssh reopen <host> replaces the transport to apply new config.
			if (existing && !options.force) {
				// cwd is session bookkeeping, not connection state: apply it in place
				// instead of paying a transport rebuild to change directories.
				if (profile.cwd?.trim()) {
					// posix.resolve() below would resolve a non-absolute cwd against
					// the LOCAL process.cwd(), corrupting every later remote path.
					if (!profile.cwd.trim().startsWith("/")) {
						throw new Error(`cwd must be an absolute remote path, got: ${profile.cwd}`);
					}
					existing.remoteCwd = profile.cwd;
				}
				const session = manager.switch(existing.remote);
				await session.transport.statusDetail(session.remote).catch(() => {});
				updateStatus(ctx);
				ctx.ui.notify(
					`SSH session switched: ${session.id} (${session.remoteCwd}) via ${session.transport.label()} - ${session.transport.connectionLine()}`,
					"info",
				);
				return;
			}
			const { session, created } = await manager.open(profile);
			// Prime the master check so the connection line is accurate immediately.
			await session.transport.statusDetail(session.remote).catch(() => {});
			updateStatus(ctx);
			const verb = created ? "SSH mode on" : "SSH session refreshed";
			ctx.ui.notify(
				`${verb}: ${session.id} (${session.remoteCwd}) via ${session.transport.label()} - ${session.transport.connectionLine()}`,
				"info",
			);
			for (const warning of session.config.warnings) {
				ctx.ui.notify(warning, "warning");
			}
		} catch (error) {
			const message = sanitizeRemoteText(error instanceof Error ? error.message : String(error));
			ctx.ui.notify(`SSH session failed: ${message}`, "warning");
			if (AUTH_DENIED.test(message) && !options.isRetry) {
				// Key-based auth failed. A stored password is now known-stale; offer
				// one (WSL cannot prompt mid-auth, so it needs the explicit retry).
				if (broker.has(profile.remote)) {
					broker.clear(profile.remote);
					ctx.ui.notify("Stored password did not work and was cleared from memory.", "warning");
				}
				const config = loadSshToolsConfig(process.env, profile.remote);
				const needsUpfrontPassword = config.transport === "wsl-session";
				if (needsUpfrontPassword && (await capturePassword(profile.remote))) {
					ctx.ui.notify(`Retrying ${profile.remote} with password authentication…`, "info");
					await openOrSwitch(profile, ctx, { force: true, isRetry: true });
					return;
				}
				if (!needsUpfrontPassword && broker.canPrompt() && !broker.has(profile.remote)) {
					ctx.ui.notify(`Reconnect ${profile.remote} (e.g. /ssh ${profile.remote}) to try password login.`, "info");
				}
			}
			const stillActive = manager.active;
			updateStatus(ctx);
			if (stillActive) {
				ctx.ui.notify(`still active: ${stillActive.id} (${stillActive.remoteCwd})`, "info");
			}
		}
	};

	const closeSessions = async (arg: string | undefined, ctx: ExtensionContext): Promise<void> => {
		noteUiCtx(ctx);
		let closed;
		try {
			closed = await manager.close(arg);
		} catch (error) {
			ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
			return;
		}
		// Passwords are session-scoped: closing a host drops its secret.
		for (const session of closed) {
			broker.clear(session.remote);
		}
		if (closed.length === 0) {
			ctx.ui.notify(arg && arg !== "all" ? `No open SSH session ${JSON.stringify(arg)}` : "SSH mode is already off", "info");
		} else {
			const parts = closed.map((c) => `${c.id}${c.message ? ` (${c.message})` : ""}`);
			ctx.ui.notify(`SSH closed: ${parts.join(", ")}`, "info");
			const active = manager.active;
			if (active) {
				ctx.ui.notify(`active session: ${active.id} (${active.remoteCwd})`, "info");
			}
		}
		updateStatus(ctx);
	};

	type Theme = { fg(color: string, text: string): string; bold(text: string): string };
	const renderCallFor = (toolName: string, argLabel: string) => (args: Record<string, unknown>, theme: Theme) => {
		const value = typeof args?.[argLabel] === "string" ? (args[argLabel] as string) : "...";
		const targetLabel = manager.active ? manager.active.id : "inactive";
		return new Text(
			`${theme.fg("toolTitle", theme.bold(toolName))} ${theme.fg("accent", value)} ${theme.fg("muted", `[${targetLabel}]`)}`,
			0,
			0,
		);
	};

	pi.registerTool({
		name: "ssh_connect",
		label: "ssh_connect",
		description:
			"Connect to an SSH host and make it the active session for the ssh_* tools. Resolves hosts from ~/.ssh/config; an already-open host is only switched to. Interactive-password hosts may need the user to run /ssh <host>.",
		promptSnippet: "Connect to an SSH host for the ssh_* tools",
		parameters: Type.Object({
			host: Type.String({ description: "Host from ~/.ssh/config (name or user@host)" }),
			cwd: Type.Optional(
				Type.String({ description: "Absolute remote working directory; applied in place when already connected" }),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			noteUiCtx(ctx);
			const cwd = params.cwd?.trim();
			if (cwd && !cwd.startsWith("/")) {
				throw new Error(`cwd must be an absolute remote path, got: ${cwd}`);
			}
			const profile = normalizeTargetArg(cwd ? `${params.host}:${cwd}` : params.host, parseSshConfigProfiles());
			await openOrSwitch(profile, ctx);
			const session = manager.active;
			// openOrSwitch swallows connect errors and keeps the previous session:
			// verify the request actually landed on the requested host.
			if (!session || session.remote !== profile.remote) {
				throw new Error(
					`Connect to ${profile.remote} failed${session ? `; still on ${session.id} (${session.remote})` : ""}. Ask the user to run /ssh ${profile.remote}.`,
				);
			}
			return {
				content: [
					{ type: "text", text: `Active SSH session: ${session.id} (${session.remote}, cwd ${session.remoteCwd})` },
				],
			};
		},
		renderCall: renderCallFor("ssh_connect", "host"),
	});

	pi.registerTool({
		name: "ssh_read",
		label: "ssh_read",
		description:
			"Read a file on the active SSH host. Relative paths are resolved against the active remote working directory.",
		promptSnippet: "Read file contents on the active SSH host",
		parameters: readBase.parameters,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			noteUiCtx(ctx);
			const session = requireActiveSession();
			const remotePath = await resolveRemoteFilePath(params.path, session);
			const tool = createReadToolDefinition(session.remoteCwd, {
				operations: createRemoteReadOps(session, remotePath),
			});
			return tool.execute(toolCallId, { ...params, path: remotePath }, signal, onUpdate, withCwd(ctx, session.remoteCwd));
		},
		renderCall: renderCallFor("ssh_read", "path"),
		renderResult: readBase.renderResult,
	});

	pi.registerTool({
		name: "ssh_write",
		label: "ssh_write",
		description:
			"Write a text file on the active SSH host. Relative paths are resolved against the active remote working directory.",
		promptSnippet: "Create or overwrite files on the active SSH host",
		parameters: writeBase.parameters,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			noteUiCtx(ctx);
			const session = requireActiveSession();
			const remotePath = await resolveRemoteFilePath(params.path, session);
			const tool = createWriteToolDefinition(session.remoteCwd, {
				operations: createRemoteWriteOps(session, remotePath),
			});
			return tool.execute(toolCallId, { ...params, path: remotePath }, signal, onUpdate, withCwd(ctx, session.remoteCwd));
		},
		renderCall: renderCallFor("ssh_write", "path"),
		renderResult: writeBase.renderResult,
	});

	pi.registerTool({
		name: "ssh_edit",
		label: "ssh_edit",
		description:
			"Edit a file on the active SSH host using exact text replacement. Relative paths are resolved against the active remote working directory.",
		promptSnippet: "Make precise file edits on the active SSH host",
		parameters: editBase.parameters,
		prepareArguments: editBase.prepareArguments,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			noteUiCtx(ctx);
			const session = requireActiveSession();
			const localCwd = process.cwd();
			const transformedParams = {
				...params,
				path: toLocalEditPath(params.path, session.remoteCwd),
			};
			const tool = createEditToolDefinition(localCwd, { operations: createRemoteEditOps(session, localCwd) });
			return tool.execute(toolCallId, transformedParams, signal, onUpdate, withCwd(ctx, localCwd));
		},
		renderCall: renderCallFor("ssh_edit", "path"),
		renderResult: editBase.renderResult,
	});

	pi.registerTool({
		name: "ssh_bash",
		label: "ssh_bash",
		description: "Execute a bash command on the active SSH host in the active remote working directory.",
		promptSnippet: "Execute bash commands on the active SSH host",
		parameters: bashBase.parameters,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			noteUiCtx(ctx);
			const session = requireActiveSession();
			const tool = createBashToolDefinition(session.remoteCwd, { operations: createRemoteBashOps(session) });
			return tool.execute(toolCallId, params, signal, onUpdate, withCwd(ctx, session.remoteCwd));
		},
		renderCall(args, theme, context) {
			const command = typeof args?.command === "string" ? args.command : "...";
			const targetLabel = manager.active ? manager.active.id : "inactive";
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			text.setText(
				`${theme.fg("toolTitle", theme.bold("ssh_bash"))} ${theme.fg("accent", command)} ${theme.fg("muted", `[${targetLabel}]`)}`,
			);
			return text;
		},
		renderResult: bashBase.renderResult,
	});

	pi.registerTool({
		name: "ssh_switch",
		label: "ssh_switch",
		description:
			"Switch the active SSH session to another open session (see /ssh status for the list). The new session keeps running tools until switched again.",
		promptSnippet: "Change which open SSH session the ssh_* tools operate on",
		parameters: Type.Object({
			host: Type.String({
				description: "Session id (or remote) of an open SSH session, e.g. from /ssh status.",
			}),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			noteUiCtx(ctx);
			const host = typeof params?.host === "string" ? params.host : "";
			const session = manager.switch(host);
			updateStatus(ctx);
			return {
				content: [
					{
						type: "text",
						text: `Active SSH session: ${session.id} (${session.remote}, cwd ${session.remoteCwd}) via ${session.transport.label()}`,
					},
				],
			};
		},
		renderCall: renderCallFor("ssh_switch", "host"),
	});

	pi.registerCommand("ssh", {
		description:
			"Remote SSH tools: /ssh, /ssh <host>[:/path], /ssh reopen <host>, /ssh status, /ssh off [host|all]. Sessions stay connected; picking a host only switches. Password login is offered automatically when key auth fails (kept in memory only).",
		getArgumentCompletions: (prefix) => {
			const options = [
				"off",
				"status",
				...manager.list().map((session) => session.id),
				...parseSshConfigProfiles().map((profile) => profile.name),
			];
			const filtered = [...new Set(options)].filter((option) => option.startsWith(prefix));
			return filtered.length > 0 ? filtered.map((option) => ({ value: option, label: option })) : null;
		},
		handler: async (args, ctx) => {
			noteUiCtx(ctx);
			const input = args.trim();
			const profiles = parseSshConfigProfiles();

			if (input === "status") {
				const sessions = manager.list();
				if (sessions.length === 0) {
					const config = loadSshToolsConfig();
					const transport = createTransport(config);
					ctx.ui.notify(`SSH mode is off (transport: ${transport.label()}, ${transport.connectionLine()})`, "info");
					return;
				}
				const active = manager.active!;
				// Surface stale-transport config: sessions run on their open-time snapshot.
				const freshTransport = loadSshToolsConfig(process.env, active.remote).transport;
				if (freshTransport !== active.config.transport) {
					ctx.ui.notify(
						`transport config changed (${active.config.transport} -> ${freshTransport}); use /ssh reopen ${active.id} to apply it`,
						"warning",
					);
				}
				const blocks = await Promise.all(
					sessions.map(async (session) => {
						const detail = sanitizeRemoteText(
							await session.transport.statusDetail(session.remote).catch(() => ""),
						);
						return [
							`${session === active ? "* " : "  "}${session.id} (${session.remote}:${session.remoteCwd})`,
							`    transport: ${session.transport.label()}`,
							`    connection: ${session.transport.connectionLine()}${detail ? ` - ${detail}` : ""}`,
							`    password: ${broker.has(session.remote) ? "set (memory only, cleared on /ssh off)" : "-"}`,
						].join("\n");
					}),
				);
				updateStatus(ctx);
				const lines = [`Open SSH sessions (${sessions.length}, * = active):`, ...blocks];
				for (const warning of active.config.warnings) {
					lines.push(warning);
				}
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			if (input === "off" || input.startsWith("off ")) {
				const arg = input === "off" ? undefined : input.slice("off ".length).trim();
				await closeSessions(arg || undefined, ctx);
				return;
			}

			if (input.startsWith("reopen ")) {
				const target = input.slice("reopen ".length).trim();
				if (!target) {
					ctx.ui.notify("usage: /ssh reopen <host>[:/path]", "warning");
					return;
				}
				await openOrSwitch(normalizeTargetArg(target, profiles), ctx, { force: true });
				return;
			}

			if (!input) {
				const sessions = manager.list();
				if (sessions.length === 0 && profiles.length === 0) {
					ctx.ui.notify("No SSH hosts found in ~/.ssh/config. Use /ssh <host>[:/path]", "warning");
					return;
				}
				const items = [
					...sessions.map((session) => (session === manager.active ? `${session.id} (active)` : session.id)),
					...profiles.map((profile) => profile.name),
					...(sessions.length > 0 ? ["off", "off all"] : []),
				];
				const picked = await ctx.ui.select("SSH target", items);
				if (!picked) {
					return;
				}
				if (picked === "off") {
					await closeSessions(undefined, ctx);
					return;
				}
				if (picked === "off all") {
					await closeSessions("all", ctx);
					return;
				}
				const open = manager.find(picked);
				if (open) {
					await openOrSwitch({ name: open.id, remote: open.remote, cwd: open.remoteCwd }, ctx);
					return;
				}
				await openOrSwitch(normalizeTargetArg(picked, profiles), ctx);
				return;
			}

			await openOrSwitch(normalizeTargetArg(input, profiles), ctx);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		await manager.close("all");
		broker.clearAll();
		// Park the askpass endpoint between sessions; ensureStarted re-arms it.
		await broker.stop();
		updateStatus(ctx);
	});

	pi.on("session_shutdown", async () => {
		// Idempotent: release every persistent channel and any multiplexed master,
		// then drop all secrets, the askpass endpoint, and the WSL helpers.
		await manager.close("all");
		broker.clearAll();
		await broker.stop();
		await removeWslAskpassHelpers().catch(() => {});
	});

	// Session state rides as an appended system message, not a system-prompt
	// section: append-only suffixes keep the provider prefix cache intact, and
	// every turn re-states the truth so nothing depends on message persistence.
	pi.on("context", async (event) => {
		const active = manager.active;
		if (!active) {
			return undefined;
		}
		const open = manager.list().map((session) => session.id);
		return {
			messages: [
				...event.messages,
				{
					role: "system" as const,
					content:
						`SSH active session: ${active.id} (${active.remote}, cwd ${active.remoteCwd})` +
						(open.length > 1 ? `. open: ${open.join(", ")}` : ""),
					timestamp: Date.now(),
				},
			],
		};
	});
}
