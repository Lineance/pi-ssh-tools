// Integration tests for the Transport layer, driven by a fake remote: a bash
// script speaking the channel protocol with scripted failures (banner, early
// exit, slow commands). No network involved.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { loadExtensionModule, discoverBash } from "./loader.mjs";
import { CHANNEL_LOOP } from "../channel.ts";

const mod = await loadExtensionModule();
const { SessionTransport, MuxTransport } = mod;
const bash = discoverBash();
// Same degradation as channel.test.mjs: without fractional `read -t` reporting
// >128 on timeout (bash 4+), the remote loop falls back to foreground execution
// and soft cancel degrades by design.
const fractionalRead = spawnSync(
	bash,
	["-c", "IFS=' ' read -r -t 0.01 x < <(sleep 1); rc=$?; [ $rc -gt 128 ] && exit 0; exit 1"],
	{ encoding: "utf8" },
).status === 0;
const cancelSkip = fractionalRead ? false : "bash lacks reliable fractional read -t; soft cancel degrades to foreground";

const sessionConfig = (overrides = {}) => ({
	transport: "ssh-session",
	sshBinary: "ssh",
	multiplex: false,
	controlPath: "/tmp/pi-ssh-mux/%C",
	controlPersist: "10m",
	serverAliveInterval: 0,
	serverAliveCountMax: 3,
	connectTimeout: 10,
	batchMode: true,
	acceptNewHostKey: true,
	sessionDir: "$HOME/.cache/pi-channel",
	sessionShell: "bash",
	warnings: [],
	...overrides,
});

/**
 * A fake remote loop. Behaviors:
 * - banner: prints a login banner to stderr before serving requests
 * - dieAfter: exits with code 9 once that many requests have been answered
 * - exitEarly: dies before reading anything (connection refused simulation)
 */
const fakeRemote = ({ banner = false, dieAfter = 9999, exitEarly = false } = {}) =>
	[
		exitEarly ? "exit 9" : "",
		banner ? 'echo "*** fake banner: activity is monitored ***" >&2' : "",
		'umask 077',
		'd="${TMPDIR:-/tmp}/fake-remote-$$"',
		'mkdir -p -- "$d"',
		"trap 'rm -rf \"$d\"' EXIT",
		"b64dec() { base64 -d 2>/dev/null || base64 -D 2>/dev/null; }",
		"n=0",
		"while IFS=' ' read -r tag tok stdb64 scriptb64; do",
		'  [ "$tag" = RUN ] || continue',
		'  printf %s "$scriptb64" | b64dec > "$d/cmd.sh"',
		'  printf "\\001%s:START\\001" "$tok"',
		'  bash "$d/cmd.sh" 2>&1',
		"  code=$?",
		'  printf "\\001%s:CODE:%s\\001" "$tok" "$code"',
		'  printf "\\001%s:ERR:\\001" "$tok"',
		"  n=$((n + 1))",
		`  [ "$n" -ge ${dieAfter} ] && exit 9`,
		"done",
	]
		.filter(Boolean)
		.join("\n");

const makeSessionTransport = (script, configOverrides, options) =>
	new SessionTransport(sessionConfig(configOverrides), {
		invocation: () => ({ program: bash, args: ["-c", script] }),
		...options,
	});

test("banner on stderr surfaces in diagnostics without failing commands", async () => {
	const transport = makeSessionTransport(fakeRemote({ banner: true }));
	try {
		const result = await transport.exec("host1", "echo hi");
		assert.equal(result.stdout.toString(), "hi\n");
		assert.equal(result.exitCode, 0);
		assert.match(await transport.statusDetail("host1"), /fake banner/);
		assert.equal(transport.connections, 1);
	} finally {
		await transport.dispose("host1");
	}
});

test("a dead channel reconnects on the next command and counts connections", async () => {
	const transport = makeSessionTransport(fakeRemote({ dieAfter: 1 }));
	try {
		const first = await transport.exec("host1", "echo one");
		assert.equal(first.stdout.toString(), "one\n");
		const second = await transport.exec("host1", "echo two");
		assert.equal(second.stdout.toString(), "two\n");
		assert.equal(transport.connections, 2, "second command rode a fresh connection");
	} finally {
		await transport.dispose("host1");
	}
});

test("connection failures arm a reconnect backoff that fails fast", async () => {
	const transport = makeSessionTransport(fakeRemote({ exitEarly: true }));
	try {
		await assert.rejects(() => transport.exec("host1", "echo one"), /SSH channel closed/);
		const t0 = performance.now();
		await assert.rejects(() => transport.exec("host1", "echo two"), /reconnecting/);
		assert.ok(performance.now() - t0 < 200, "backoff rejects without spawning");
		// After the window the retry is allowed again (and fails for real).
		await new Promise((resolve) => setTimeout(resolve, 2200));
		await assert.rejects(() => transport.exec("host1", "echo three"), /SSH channel closed/);
	} finally {
		await transport.dispose("host1");
	}
});

test("timeout cancels the remote command and keeps the session usable", { skip: cancelSkip }, async () => {
	const transport = makeSessionTransport(CHANNEL_LOOP);
	try {
		await assert.rejects(() => transport.exec("host1", "sleep 5", { timeoutSeconds: 0.5 }), /timeout/);
		assert.equal(transport.connections, 1, "cancel did not tear the connection down");
		const next = await transport.exec("host1", "echo back");
		assert.equal(next.stdout.toString(), "back\n");
	} finally {
		await transport.dispose("host1");
	}
});

test("heartbeat probes idle sessions and reports health", async () => {
	let healthReports = 0;
	const transport = makeSessionTransport(CHANNEL_LOOP, { serverAliveInterval: 0.2 }, {
		onHealth: () => {
			healthReports += 1;
		},
	});
	try {
		await transport.exec("host1", "echo one");
		await new Promise((resolve) => setTimeout(resolve, 1500));
		assert.ok(healthReports >= 1, "onHealth fired after an idle probe");
		assert.equal(transport.connections, 1, "probes reuse the connection");
		const next = await transport.exec("host1", "echo two");
		assert.equal(next.stdout.toString(), "two\n");
	} finally {
		await transport.dispose("host1");
	}
});

test("mux transport arms backoff on spawn failures and recovers after the window", async () => {
	const transport = new MuxTransport(sessionConfig({ transport: "native", sshBinary: "no-such-ssh-binary" }));
	try {
		await assert.rejects(() => transport.exec("host1", "echo one"), /no-such-ssh-binary/);
		await assert.rejects(() => transport.exec("host1", "echo two"), /reconnecting/);
		await new Promise((resolve) => setTimeout(resolve, 2200));
		await assert.rejects(() => transport.exec("host1", "echo three"), /no-such-ssh-binary/);
	} finally {
		await transport.dispose("host1");
	}
});
