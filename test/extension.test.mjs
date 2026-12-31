import assert from "node:assert/strict";
import { test } from "node:test";
import { loadExtensionModule } from "./loader.mjs";

const mod = await loadExtensionModule();
const sshToolsExtension = mod.default;

function fakePi() {
	const tools = new Map();
	const commands = new Map();
	const handlers = new Map();
	let active = ["read", "write", "edit", "bash"];
	return {
		tools,
		commands,
		handlers,
		registerTool: (tool) => {
			tools.set(tool.name, tool);
			active.push(tool.name);
		},
		registerCommand: (name, command) => commands.set(name, command),
		on: (event, handler) => handlers.set(event, handler),
		getActiveTools: () => active,
		setActiveTools: (next) => {
			active = next;
		},
		activeTools: () => active,
	};
}

function fakeCtx() {
	const notices = [];
	const statuses = new Map();
	return {
		notices,
		statuses,
		cwd: process.cwd(),
		sessionManager: { getSessionId: () => "test", getSessionFile: () => undefined },
		ui: {
			notify: (message, level) => notices.push({ message, level }),
			setStatus: (key, value) => (value === undefined ? statuses.delete(key) : statuses.set(key, value)),
			select: async () => undefined,
			theme: { fg: (_color, text) => text },
		},
	};
}

/** Offline SessionDeps: recording transports, deterministic cwd resolution. */
function fakeDeps() {
	const transports = [];
	return {
		transports,
		loadConfig: () => ({
			transport: "ssh-session",
			sshBinary: "ssh",
			multiplex: false,
			controlPath: "/tmp/pi-ssh-mux/%C",
			controlPersist: "10m",
			serverAliveInterval: 30,
			serverAliveCountMax: 3,
			connectTimeout: 10,
			batchMode: true,
			acceptNewHostKey: true,
			sessionDir: "$HOME/.cache/pi-channel",
			sessionShell: "bash",
			warnings: [],
		}),
		resolveCwd: async (profile) => profile.cwd?.trim() || `/home/${profile.remote}`,
		createTransport: () => {
			const transport = {
				kind: "ssh-session",
				isSession: true,
				multiplex: false,
				prepared: 0,
				disposed: 0,
				executed: [],
				label: () => "ssh-session",
				connectionLine: () => "session channel not started",
				promptNote: () => "session note",
				prepare: async () => {
					transport.prepared += 1;
				},
				statusDetail: async () => "",
				exec: async (remote, command, options) => {
					transport.executed.push({ remote, command, stdin: options?.stdin });
					return { stdout: Buffer.from(`cwd-of-${remote}\n`), stderr: Buffer.alloc(0), exitCode: 0 };
				},
				dispose: async () => {
					transport.disposed += 1;
					return "ssh session closed";
				},
			};
			transports.push(transport);
			return transport;
		},
	};
}

async function openHost(pi, deps, host) {
	await pi.commands.get("ssh").handler(host, fakeCtx());
}

test("registers the six ssh tools and the /ssh command", () => {
	const pi = fakePi();
	sshToolsExtension(pi);
	assert.deepEqual([...pi.tools.keys()], [
		"ssh_connect",
		"ssh_read",
		"ssh_write",
		"ssh_edit",
		"ssh_bash",
		"ssh_switch",
	]);
	assert.ok(pi.commands.has("ssh"));
	for (const event of ["session_start", "session_shutdown", "context"]) {
		assert.ok(pi.handlers.has(event), `missing ${event} handler`);
	}
});

test("ssh tools are active from session start", async () => {
	const pi = fakePi();
	sshToolsExtension(pi);
	const ctx = fakeCtx();
	await pi.handlers.get("session_start")({}, ctx);
	assert.deepEqual(
		[...pi.activeTools()].sort(),
		["bash", "edit", "read", "ssh_bash", "ssh_connect", "ssh_edit", "ssh_read", "ssh_switch", "ssh_write", "write"],
	);
	assert.equal(ctx.statuses.size, 0);
});

test("tools refuse to run outside ssh mode", async () => {
	const pi = fakePi();
	sshToolsExtension(pi);
	const ctx = fakeCtx();
	await pi.handlers.get("session_start")({}, ctx);
	await assert.rejects(
		() => pi.tools.get("ssh_read").execute("id", { path: "README.md" }, undefined, undefined, ctx),
		/SSH mode is off/,
	);
});

test("/ssh status reports transport and connection state when idle", async () => {
	const pi = fakePi();
	sshToolsExtension(pi);
	const ctx = fakeCtx();
	await pi.handlers.get("session_start")({}, ctx);
	await pi.commands.get("ssh").handler("status", ctx);
	const notice = ctx.notices.at(-1);
	assert.equal(notice.level, "info");
	assert.match(notice.message, /SSH mode is off/);
	assert.match(notice.message, /transport: ssh-session/);
});

test("/ssh off is a no-op when already off", async () => {
	const pi = fakePi();
	sshToolsExtension(pi);
	const ctx = fakeCtx();
	await pi.commands.get("ssh").handler("off", ctx);
	assert.match(ctx.notices.at(-1).message, /already off/);
});

test("context adds nothing without sessions", async () => {
	const pi = fakePi();
	sshToolsExtension(pi);
	const ctx = fakeCtx();
	await pi.handlers.get("session_start")({}, ctx);
	assert.equal(await pi.handlers.get("context")({ messages: [] }), undefined);
});

test("/ssh <host> opens a session and reports the connection", async () => {
	const deps = fakeDeps();
	const pi = fakePi();
	sshToolsExtension(pi, deps);
	const ctx = fakeCtx();
	await pi.commands.get("ssh").handler("hostA", ctx);
	assert.deepEqual(
		pi.activeTools().sort(),
		["bash", "edit", "read", "ssh_bash", "ssh_connect", "ssh_edit", "ssh_read", "ssh_switch", "ssh_write", "write"],
	);
	const notice = ctx.notices.find((n) => /SSH mode on/.test(n.message));
	assert.match(notice.message, /hostA \(\/home\/hostA\)/);
	assert.match(notice.message, /via ssh-session/);
	assert.ok(deps.transports[0].prepared >= 1, "transport prepared");
	// status bar lists the session (plain id:/cwd, no markers)
	const status = [...ctx.statuses.values()][0];
	assert.equal(status, "hostA:/home/hostA");
});

test("ssh_read executes the injected read ops against the active session", async () => {
	const deps = fakeDeps();
	const pi = fakePi();
	sshToolsExtension(pi, deps);
	await pi.commands.get("ssh").handler("hostA", fakeCtx());
	const tool = pi.tools.get("ssh_read");
	await tool.execute("id", { path: "README.md" }, undefined, undefined, fakeCtx());
	const commands = deps.transports[0].executed.map((e) => e.command);
	assert.ok(
		commands.includes("cat '/home/hostA/README.md'"),
		`missing quoted cat command, got: ${commands.join(" | ")}`,
	);
	assert.ok(
		commands.some((c) => c.startsWith("test -r '/home/hostA/README.md'")),
		`missing access check, got: ${commands.join(" | ")}`,
	);
});

test("ssh_connect opens a host and reports the active session", async () => {
	const deps = fakeDeps();
	const pi = fakePi();
	sshToolsExtension(pi, deps);
	const ctx = fakeCtx();
	const result = await pi.tools.get("ssh_connect").execute("id", { host: "hostB" }, undefined, undefined, ctx);
	assert.match(result.content[0].text, /Active SSH session: hostB \(hostB, cwd \/home\/hostB\)/);
	assert.equal(deps.transports.length, 1);
	// Reconnecting an open host only switches to it; no second transport.
	const again = await pi.tools.get("ssh_connect").execute("id2", { host: "hostB" }, undefined, undefined, ctx);
	assert.match(again.content[0].text, /Active SSH session: hostB/);
	assert.equal(deps.transports.length, 1);
});

test("context injects the active session as a trailing system message", async () => {
	const deps = fakeDeps();
	const pi = fakePi();
	sshToolsExtension(pi, deps);
	await pi.commands.get("ssh").handler("hostA", fakeCtx());
	const event = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };
	const result = await pi.handlers.get("context")(event);
	assert.equal(result.messages.length, 2);
	const note = result.messages.at(-1);
	assert.equal(note.role, "system");
	assert.match(note.content, /SSH active session: hostA \(hostA, cwd \/home\/hostA\)/);
});

test("context message points at the active session after a switch", async () => {
	const pi = fakePi();
	sshToolsExtension(pi, fakeDeps());
	await pi.commands.get("ssh").handler("hostA", fakeCtx());
	await pi.commands.get("ssh").handler("hostB", fakeCtx());
	const result = await pi.handlers.get("context")({ messages: [] });
	assert.match(result.messages.at(-1).content, /SSH active session: hostB/);
});

test("context stays quiet when no session is open", async () => {
	const pi = fakePi();
	sshToolsExtension(pi, fakeDeps());
	await pi.commands.get("ssh").handler("hostA", fakeCtx());
	await pi.commands.get("ssh").handler("off", fakeCtx());
	const result = await pi.handlers.get("context")({ messages: [{ role: "user", content: "hi", timestamp: 1 }] });
	assert.equal(result, undefined);
});

test("ssh_connect applies cwd in place without reopening the transport", async () => {
	const deps = fakeDeps();
	const pi = fakePi();
	sshToolsExtension(pi, deps);
	await pi.tools.get("ssh_connect").execute("id", { host: "hostA" }, undefined, undefined, fakeCtx());
	assert.equal(deps.transports.length, 1);
	await pi.tools
		.get("ssh_connect")
		.execute("id2", { host: "hostA", cwd: "/var/log" }, undefined, undefined, fakeCtx());
	assert.equal(deps.transports.length, 1, "no transport rebuild for a directory change");
	await pi.tools
		.get("ssh_bash")
		.execute("id3", { command: "tail -n 5 x.log" }, undefined, undefined, fakeCtx());
	const script = deps.transports[0].executed.at(-1).stdin ?? "";
	assert.ok(script.startsWith("cd '/var/log'"), `expected cd prefix, got: ${script}`);
});

test("ssh_connect rejects a relative cwd without touching state", async () => {
	const deps = fakeDeps();
	const pi = fakePi();
	sshToolsExtension(pi, deps);
	await pi.tools.get("ssh_connect").execute("id", { host: "hostA" }, undefined, undefined, fakeCtx());
	await assert.rejects(
		() => pi.tools.get("ssh_connect").execute("id2", { host: "hostA", cwd: "logs" }, undefined, undefined, fakeCtx()),
		/absolute remote path/,
	);
	await pi.tools.get("ssh_bash").execute("id3", { command: "pwd" }, undefined, undefined, fakeCtx());
	const script = deps.transports[0].executed.at(-1).stdin ?? "";
	assert.ok(script.startsWith("cd '/home/hostA'"), `state corrupted, got: ${script}`);
});

test("ssh_edit maps relative and absolute paths onto quoted remote commands", async () => {
	const deps = fakeDeps();
	const pi = fakePi();
	sshToolsExtension(pi, deps);
	await pi.commands.get("ssh").handler("hostA", fakeCtx());
	const tool = pi.tools.get("ssh_edit");
	// Relative path: resolved against the remote working directory.
	await tool.execute("id", { path: "notes.txt", edits: [{ oldText: "a", newText: "b" }] }, undefined, undefined, fakeCtx());
	let commands = deps.transports[0].executed.map((e) => e.command);
	assert.ok(commands.includes("cat > '/home/hostA/notes.txt'"), `missing quoted write: ${commands.join(" | ")}`);
	// Absolute path inside the working directory: reduced by toLocalEditPath first.
	await tool.execute("id", { path: "/home/hostA/notes.txt", edits: [] }, undefined, undefined, fakeCtx());
	commands = deps.transports[0].executed.map((e) => e.command);
	assert.ok(commands.includes("cat '/home/hostA/notes.txt'"), `missing quoted read: ${commands.join(" | ")}`);
	// Absolute path outside the working directory must be refused.
	await assert.rejects(
		() =>
			tool.execute(
				"id",
				{ path: "/etc/passwd", edits: [] },
				undefined,
				undefined,
				fakeCtx(),
			),
		/outside the active SSH working directory/,
	);
});

test("opening a second host keeps the first session connected and active follows", async () => {
	const deps = fakeDeps();
	const pi = fakePi();
	sshToolsExtension(pi, deps);
	await pi.commands.get("ssh").handler("hostA", fakeCtx());
	await pi.commands.get("ssh").handler("hostB", fakeCtx());
	assert.equal(deps.transports.length, 2);
	assert.equal(deps.transports[0].disposed, 0, "first session stays connected");
	// switch back via the ssh_switch tool
	const result = await pi.tools.get("ssh_switch").execute("id", { host: "hostA" }, undefined, undefined, fakeCtx());
	assert.match(result.content[0].text, /Active SSH session: hostA/);
});

test("ssh_switch rejects unknown hosts and lists what is open", async () => {
	const pi = fakePi();
	sshToolsExtension(pi, fakeDeps());
	await pi.commands.get("ssh").handler("hostA", fakeCtx());
	await assert.rejects(
		() => pi.tools.get("ssh_switch").execute("id", { host: "nope" }, undefined, undefined, fakeCtx()),
		/No open SSH session "nope" \(open: hostA\)/,
	);
});

test("/ssh off <host> closes only that host and falls back to the remaining one", async () => {
	const deps = fakeDeps();
	const pi = fakePi();
	sshToolsExtension(pi, deps);
	const ctx = fakeCtx();
	await pi.commands.get("ssh").handler("hostA", ctx);
	await pi.commands.get("ssh").handler("hostB", ctx);
	await pi.commands.get("ssh").handler("off hostA", ctx);
	assert.equal(deps.transports[0].disposed, 1, "hostA transport disposed");
	assert.equal(deps.transports[1].disposed, 0, "hostB transport untouched");
	assert.match(ctx.notices.at(-1).message, /active session: hostB/);
	// Tools stay active across close; they error clearly when no session remains.
	assert.ok(pi.activeTools().includes("ssh_read"));
});

test("closing the last session keeps the tools active", async () => {
	const pi = fakePi();
	sshToolsExtension(pi, fakeDeps());
	const ctx = fakeCtx();
	await pi.commands.get("ssh").handler("hostA", ctx);
	await pi.commands.get("ssh").handler("off", ctx);
	assert.ok(pi.activeTools().includes("ssh_bash"));
	assert.equal(ctx.statuses.size, 0);
	assert.match(ctx.notices.at(-1).message, /SSH closed: hostA \(ssh session closed\)/);
});

test("picking an already open host switches instead of reconnecting", async () => {
	const deps = fakeDeps();
	const pi = fakePi();
	sshToolsExtension(pi, deps);
	const ctx = fakeCtx();
	await pi.commands.get("ssh").handler("hostA", ctx);
	const executionsBefore = deps.transports[0].executed.length;
	await pi.commands.get("ssh").handler("hostA", ctx);
	assert.match(ctx.notices.at(-1).message, /SSH session switched: hostA/);
	assert.equal(deps.transports.length, 1, "no new transport created");
	assert.ok(deps.transports[0].disposed === 0);
	assert.ok(deps.transports[0].executed.length >= executionsBefore);
});

test("session_shutdown closes every session", async () => {
	const deps = fakeDeps();
	const pi = fakePi();
	sshToolsExtension(pi, deps);
	await pi.commands.get("ssh").handler("hostA", fakeCtx());
	await pi.commands.get("ssh").handler("hostB", fakeCtx());
	await pi.handlers.get("session_shutdown")();
	assert.equal(deps.transports.filter((t) => t.disposed === 1).length, 2);
});

test("context message tracks the session across close and reopen", async () => {
	const pi = fakePi();
	sshToolsExtension(pi, fakeDeps());
	await pi.commands.get("ssh").handler("hostA", fakeCtx());
	const first = await pi.handlers.get("context")({ messages: [] });
	assert.match(first.messages.at(-1).content, /SSH active session: hostA/);
	await pi.commands.get("ssh").handler("off", fakeCtx());
	assert.equal(await pi.handlers.get("context")({ messages: [] }), undefined);
	await pi.commands.get("ssh").handler("hostB", fakeCtx());
	const second = await pi.handlers.get("context")({ messages: [] });
	assert.match(second.messages.at(-1).content, /SSH active session: hostB/);
});
