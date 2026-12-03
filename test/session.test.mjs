import assert from "node:assert/strict";
import { test } from "node:test";
import { loadExtensionModule } from "./loader.mjs";

const mod = await loadExtensionModule();
const { SshSessionManager } = mod;

function fakeDeps() {
	const transports = [];
	const deps = {
		transports,
		openFailures: [],
		failCwdFor: null,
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
		resolveCwd: async (profile) => {
			if (deps.failCwdFor === profile.remote) {
				throw new Error("SSH failed (255): connection refused");
			}
			return profile.cwd?.trim() || `/home/${profile.remote}`;
		},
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
				statusMarker: () => " [sess]",
				promptNote: () => "note",
				prepare: async () => {
					transport.prepared += 1;
				},
				statusDetail: async () => "",
				exec: async (remote, command) => {
					transport.executed.push({ remote, command });
					return {
						stdout: Buffer.from(`/home/${remote}\n`),
						stderr: Buffer.alloc(0),
						exitCode: 0,
					};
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
	return deps;
}

const profile = (name, remote, cwd) => ({ name, remote, cwd });

test("failed reopen leaves identity, transport, and cwd untouched", async () => {
	const deps = fakeDeps();
	const manager = new SshSessionManager(deps);
	const session = (await manager.open(profile("web", "web1"))).session;
	deps.failCwdFor = "web1";
	await assert.rejects(() => manager.open(profile("webprod", "web1")), /connection refused/);
	assert.equal(manager.active, session);
	assert.equal(manager.list().length, 1);
	assert.equal(session.id, "web", "identity not renamed on failed reopen");
	assert.equal(session.remoteCwd, "/home/web1", "cwd untouched");
	assert.equal(session.transport.disposed, 0, "running transport not disposed");
	assert.equal(manager.find("webprod"), null);
});

test("open expands a tilde cwd through the transport", async () => {
	const deps = fakeDeps();
	const manager = new SshSessionManager(deps);
	const { session } = await manager.open(profile("h1", "host1", "~/logs"));
	assert.equal(session.remoteCwd, "/home/host1/logs");
	assert.ok(
		deps.transports[0].executed.some((e) => e.command.includes("$HOME")),
		"HOME lookup rode the transport",
	);
});

test("open creates a session, resolves cwd, prepares the transport, and sets it active", async () => {
	const deps = fakeDeps();
	const manager = new SshSessionManager(deps);
	const { session, created } = await manager.open(profile("h1", "host1"));
	assert.equal(created, true);
	assert.equal(session.id, "h1");
	assert.equal(session.remote, "host1");
	assert.equal(session.remoteCwd, "/home/host1");
	assert.equal(manager.active, session);
	assert.equal(deps.transports[0].prepared, 1);
});

test("open honors an explicit cwd without touching the transport", async () => {
	const deps = fakeDeps();
	const manager = new SshSessionManager(deps);
	const { session } = await manager.open(profile("h1", "host1", "/var/log"));
	assert.equal(session.remoteCwd, "/var/log");
	assert.equal(deps.transports[0].executed.length, 0, "no pwd roundtrip for explicit cwd");
});

test("opening a second host keeps both sessions and moves the active pointer", async () => {
	const deps = fakeDeps();
	const manager = new SshSessionManager(deps);
	const first = (await manager.open(profile("h1", "host1"))).session;
	const second = (await manager.open(profile("h2", "host2"))).session;
	assert.deepEqual(manager.list(), [first, second]);
	assert.equal(manager.active, second);
	assert.equal(first.transport.disposed, 0, "first connection untouched");
	manager.switch("h1");
	assert.equal(manager.active, first);
});

test("re-opening the same host replaces the transport and re-resolves cwd", async () => {
	const deps = fakeDeps();
	const manager = new SshSessionManager(deps);
	const first = (await manager.open(profile("h1", "host1"))).session;
	const oldTransport = first.transport;
	const second = await manager.open(profile("h1", "host1"));
	assert.equal(second.created, false);
	assert.equal(manager.list().length, 1, "still one session per remote");
	assert.equal(oldTransport.disposed, 1, "old transport disposed");
	assert.notEqual(second.session.transport, oldTransport, "transport replaced");
	assert.equal(manager.active, second.session);
});

test("profiles sharing one remote share one session", async () => {
	const deps = fakeDeps();
	const manager = new SshSessionManager(deps);
	await manager.open(profile("web", "host1"));
	await manager.open(profile("db", "host1"));
	assert.equal(manager.list().length, 1);
	assert.equal(manager.active.id, "db", "re-open updates identity and cwd pointer");
});

test("switch by id or remote; unknown ids throw and list open sessions", async () => {
	const deps = fakeDeps();
	const manager = new SshSessionManager(deps);
	const session = (await manager.open(profile("h1", "host1"))).session;
	assert.equal(manager.switch("host1"), session, "switch by remote");
	assert.equal(manager.switch("h1"), session, "switch by id");
	assert.throws(() => manager.switch("nope"), /No open SSH session "nope" \(open: h1\)/);
});

test("close without sessions is a no-op; close unknown id rejects", async () => {
	const deps = fakeDeps();
	const manager = new SshSessionManager(deps);
	assert.deepEqual(await manager.close(), []);
	assert.deepEqual(await manager.close("all"), []);
	await assert.rejects(() => manager.close("ghost"), /No open SSH session "ghost" \(open: none\)/);
});

test("close(id) disposes only that session and promotes the oldest remaining one", async () => {
	const deps = fakeDeps();
	const manager = new SshSessionManager(deps);
	const h1 = (await manager.open(profile("h1", "host1"))).session;
	const h2 = (await manager.open(profile("h2", "host2"))).session;
	const closed = await manager.close("host2");
	assert.deepEqual(closed, [{ id: "h2", remote: "host2", message: "ssh session closed" }]);
	assert.equal(h2.transport.disposed, 1);
	assert.equal(h1.transport.disposed, 0);
	assert.equal(manager.active, h1, "remaining session becomes active");
	assert.deepEqual(manager.list(), [h1]);
});

test("close() closes the active session; close(all) closes everything", async () => {
	const deps = fakeDeps();
	const manager = new SshSessionManager(deps);
	await manager.open(profile("h1", "host1"));
	await manager.open(profile("h2", "host2"));
	await manager.close();
	assert.equal(manager.list().length, 1);
	assert.equal(deps.transports.filter((t) => t.disposed === 1).length, 1);
	await manager.close("all");
	assert.equal(manager.list().length, 0);
	assert.equal(manager.active, null);
	assert.equal(deps.transports.filter((t) => t.disposed === 1).length, 2);
});

test("failed open leaves state untouched and the previous session active", async () => {
	const deps = fakeDeps();
	const manager = new SshSessionManager(deps);
	const keep = (await manager.open(profile("h1", "host1"))).session;
	deps.failCwdFor = "dead";
	await assert.rejects(() => manager.open(profile("bad", "dead")), /connection refused/);
	assert.equal(manager.active, keep);
	assert.equal(manager.list().length, 1);
	assert.deepEqual(await manager.close("all"), [{ id: "h1", remote: "host1", message: "ssh session closed" }]);
});

test("session.ok rejects on non-zero exit with stderr text", async () => {
	const deps = fakeDeps();
	const manager = new SshSessionManager(deps);
	const session = (await manager.open(profile("h1", "host1"))).session;
	const okExec = session.transport.exec;
	session.transport.exec = async (remote, command) => {
		if (command.includes("shadow")) {
			return { stdout: Buffer.alloc(0), stderr: Buffer.from("permission denied\n"), exitCode: 2 };
		}
		return okExec(remote, command);
	};
	await assert.rejects(() => session.ok("cat /etc/shadow"), /SSH failed \(2\): permission denied/);
	const stdout = await session.ok("echo hi");
	assert.equal(stdout.toString(), "/home/host1\n");
});
