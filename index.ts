import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, isAbsolute, join, posix, relative, sep } from "node:path";
import { Type } from "typebox";
import {
	assertSafeRemote,
	createTransport,
	loadSshToolsConfig,
	shellQuote,
} from "./transport.ts";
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
import { Text } from "@earendil-works/pi-tui";

// Public API re-exports: scripts and tests consume these through the extension module.
export {
	assertSafeRemote,
	buildSshControlInvocation,
	buildSessionInvocation,
	buildSshInvocation,
	createTransport,
	isSessionKind,
	isSessionTransport,
	loadSshToolsConfig,
	MuxTransport,
	parseSshToolsConfig,
	SessionTransport,
} from "./transport.ts";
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
const SSH_TOOL_NAMES = ["ssh_read", "ssh_write", "ssh_edit", "ssh_bash", "ssh_switch"] as const;
const SSH_CONFIG_PATH = join(homedir(), ".ssh", "config");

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

function enableSshTools(pi: ExtensionAPI) {
	const next = new Set(pi.getActiveTools());
	for (const name of SSH_TOOL_NAMES) {
		next.add(name);
	}
	pi.setActiveTools(Array.from(next));
}

function disableSshTools(pi: ExtensionAPI) {
	const next = pi.getActiveTools().filter((name) => !SSH_TOOL_NAMES.includes(name as (typeof SSH_TOOL_NAMES)[number]));
	pi.setActiveTools(next);
}

export default function sshToolsExtension(pi: ExtensionAPI, deps: SessionDeps = defaultSessionDeps) {
	const manager = new SshSessionManager(deps);

	const readBase = createReadToolDefinition("/");
	const writeBase = createWriteToolDefinition("/");
	const editBase = createEditToolDefinition("/");
	const bashBase = createBashToolDefinition("/");

	const requireActiveSession = (): SshSession => {
		const session = manager.active;
		if (!session) {
			throw new Error("SSH mode is off. Use /ssh <host> first.");
		}
		return session;
	};

	const updateStatus = (ctx: ExtensionContext) => {
		const sessions = manager.list();
		if (sessions.length === 0) {
			ctx.ui.setStatus(SSH_STATUS_KEY, undefined);
			return;
		}
		const parts = sessions.map(
			(session) =>
				`${session === manager.active ? "* " : ""}${session.id}:${session.remoteCwd}${session.transport.statusMarker()}`,
		);
		ctx.ui.setStatus(SSH_STATUS_KEY, ctx.ui.theme.fg("accent", parts.join(" | ")));
	};

	/** Opens the host (or refreshes the open session), then makes it active. */
	const openOrSwitch = async (
		profile: SshProfile,
		ctx: ExtensionContext,
		options: { force?: boolean } = {},
	): Promise<void> => {
		const existing = manager.find(profile.remote) ?? manager.find(profile.name);
		try {
			// A plain /ssh <open-host> only switches; connections are the expensive
			// resource. /ssh reopen <host> replaces the transport to apply new config.
			if (existing && !options.force && !profile.cwd?.trim()) {
				const session = manager.switch(existing.remote);
				updateStatus(ctx);
				ctx.ui.notify(
					`SSH session switched: ${session.id} (${session.remoteCwd}) via ${session.transport.label()} - ${session.transport.connectionLine()}`,
					"info",
				);
				return;
			}
			const { session, created } = await manager.open(profile);
			enableSshTools(pi);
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
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`SSH session failed: ${message}`, "warning");
			const stillActive = manager.active;
			updateStatus(ctx);
			if (stillActive) {
				ctx.ui.notify(`still active: ${stillActive.id} (${stillActive.remoteCwd})`, "info");
			}
		}
	};

	const closeSessions = async (arg: string | undefined, ctx: ExtensionContext): Promise<void> => {
		let closed;
		try {
			closed = await manager.close(arg);
		} catch (error) {
			ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
			return;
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
		if (!manager.active) {
			disableSshTools(pi);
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
		name: "ssh_read",
		label: "ssh_read",
		description:
			"Read a file on the active SSH host. Relative paths are resolved against the active remote working directory.",
		promptSnippet: "Read file contents on the active SSH host",
		promptGuidelines: ["Use ssh_read when the task is on the active SSH host instead of the local machine."],
		parameters: readBase.parameters,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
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
		promptGuidelines: ["Use ssh_write only for new files or full rewrites on the active SSH host."],
		parameters: writeBase.parameters,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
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
		promptGuidelines: [
			"Use ssh_edit for precise remote changes.",
			"Each edits[].oldText must match exactly on the remote file.",
		],
		parameters: editBase.parameters,
		prepareArguments: editBase.prepareArguments,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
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
		promptGuidelines: ["Use ssh_bash when the command must run on the active SSH host rather than locally."],
		parameters: bashBase.parameters,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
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
		promptGuidelines: [
			"Use ssh_switch to move between hosts that are already connected.",
			"After switching, ssh_read/ssh_write/ssh_edit/ssh_bash target the new host.",
		],
		parameters: Type.Object({
			host: Type.String({
				description: "Session id (or remote) of an open SSH session, e.g. from /ssh status.",
			}),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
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
			"Remote SSH tools: /ssh, /ssh <host>[:/path], /ssh reopen <host>, /ssh status, /ssh off [host|all]. Sessions stay connected; picking a host only switches.",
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
						const detail = await session.transport.statusDetail(session.remote).catch(() => "");
						return [
							`${session === active ? "* " : "  "}${session.id} (${session.remote}:${session.remoteCwd})`,
							`    transport: ${session.transport.label()}`,
							`    connection: ${session.transport.connectionLine()}${detail ? ` - ${detail}` : ""}`,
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
		disableSshTools(pi);
		updateStatus(ctx);
	});

	pi.on("session_shutdown", async () => {
		// Idempotent: release every persistent channel and any multiplexed master.
		await manager.close("all");
	});

	pi.on("before_agent_start", async (event) => {
		const sessions = manager.list();
		if (sessions.length === 0) {
			return;
		}
		const active = manager.active!;
		const lines = sessions.map(
			(session) =>
				`${session === active ? "* " : "  "}${session.id} — ${session.remote}, cwd ${session.remoteCwd}, transport ${session.transport.label()}: ${session.transport.promptNote()}`,
		);
		return {
			systemPrompt:
				event.systemPrompt +
				`\n\nSSH mode is active for this turn.\nActive session: ${active.id} (${active.remote}, working directory ${active.remoteCwd})\nOpen sessions:\n${lines.join("\n")}\nUse ssh_read, ssh_write, ssh_edit, and ssh_bash for remote work on the active session; call ssh_switch {host} to change the active session mid-turn. Local read/write/edit/bash still operate on the local machine.`,
		};
	});
}
