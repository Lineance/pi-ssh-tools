import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { loadExtensionModule } from "./loader.mjs";

const mod = await loadExtensionModule();
const {
	AskpassBroker,
	PasswordStore,
	ASKPASS_RUNNER_WINDOWS,
	buildAskpassSpawnEnv,
	buildSessionInvocation,
	buildSshInvocation,
	buildWslPasswordSpawnEnv,
	isPasswordStylePrompt,
	parsePasswordPrompt,
	SessionTransport,
	setAskpassEnvProvider,
	WSL_ASKPASS_HELPER_SCRIPT,
} = mod;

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
 * Runs the real askpass runner against the broker's in-process endpoint. The
 * child must be async: the HTTP server lives on this process's event loop, so
 * a blocking spawnSync would deadlock.
 */
const runAskpass = (env, prompt) =>
	new Promise((resolve, reject) => {
		const args = [env.PI_SSH_ASKPASS_MAIN];
		if (prompt !== undefined) {
			args.push(prompt);
		}
		const child = spawn(process.execPath, args, {
			env: { ...process.env, ...env },
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		const stdout = [];
		const stderr = [];
		const timer = setTimeout(() => {
			child.kill();
			reject(new Error("askpass runner timed out"));
		}, 15000);
		child.stdout.on("data", (chunk) => stdout.push(chunk));
		child.stderr.on("data", (chunk) => stderr.push(chunk));
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (status) => {
			clearTimeout(timer);
			resolve({ status, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") });
		});
	});

test("password store keeps secrets per remote and clears on demand", () => {
	const store = new PasswordStore();
	assert.equal(store.has("web"), false);
	store.set("web", "sekret");
	assert.equal(store.has("web"), true);
	assert.equal(store.get("web"), "sekret");
	store.set("db", "other");
	store.clear("web");
	assert.equal(store.has("web"), false);
	assert.equal(store.has("db"), true);
	store.clearAll();
	assert.equal(store.has("db"), false);
});

test("askpass spawn env contains pointers but never the password", async () => {
	const broker = new AskpassBroker({});
	try {
		broker.passwords.set("web", "super-secret-value");
		const env = await broker.pipeSpawnEnv("web");
		assert.ok(env, "broker should arm the endpoint");
		assert.equal(env.SSH_ASKPASS_REQUIRE, "force");
		assert.ok(env.SSH_ASKPASS, "runner path present");
		assert.ok(env.PI_SSH_ASKPASS_HANDLE, "ipc handle present");
		assert.ok(env.PI_SSH_ASKPASS_NODE, "node path present");
		assert.ok(env.PI_SSH_ASKPASS_MAIN, "main script present");
		assert.ok(env.PI_SSH_ASKPASS_TOKEN, "token present");
		for (const [key, value] of Object.entries(env)) {
			assert.ok(
				!String(value).includes("super-secret-value"),
				`env var ${key} must not contain the password`,
			);
		}
	} finally {
		await broker.stop();
	}
});

test("wsl password env forwards the secret through WSLENV only", () => {
	const env = buildWslPasswordSpawnEnv("wsl-pass-123", "/tmp/pi-ssh-askpass.AbCd1234/helper.sh");
	assert.equal(env.PI_SSH_PASSWORD, "wsl-pass-123");
	assert.equal(env.SSH_ASKPASS, "/tmp/pi-ssh-askpass.AbCd1234/helper.sh");
	assert.equal(env.SSH_ASKPASS_REQUIRE, "force");
	assert.match(env.WSLENV, /(^|:)PI_SSH_PASSWORD\/u/);
	assert.match(env.WSLENV, /SSH_ASKPASS\/u/);
	assert.match(env.WSLENV, /SSH_ASKPASS_REQUIRE\/u/);
	assert.match(env.WSLENV, /DISPLAY\/u/);
});

test("wsl helper script reads only the forwarded variable", () => {
	assert.match(WSL_ASKPASS_HELPER_SCRIPT, /^#!\/bin\/sh\n/);
	assert.match(WSL_ASKPASS_HELPER_SCRIPT, /printf '%s\\n' "\$PI_SSH_PASSWORD"/);
	assert.doesNotMatch(WSL_ASKPASS_HELPER_SCRIPT, /echo/);
});

// H-1 regression: the Windows askpass runner must not forward arguments.
// cmd.exe re-parses the command line with its own quoting rules, so a
// server-controlled prompt containing " or % could escape quoting and run
// commands. POSIX keeps "$@" (safe single-argv semantics).
test("windows askpass runner never forwards server-controlled argv", () => {
	assert.ok(!ASKPASS_RUNNER_WINDOWS.includes("%*"), "%* forwards argv through the cmd parser");
	assert.ok(!ASKPASS_RUNNER_WINDOWS.includes("%1"), "positional args must not be forwarded");
	assert.match(ASKPASS_RUNNER_WINDOWS, /^@echo off\r\n/);
	assert.match(ASKPASS_RUNNER_WINDOWS, /PI_SSH_ASKPASS_NODE/);
});

test("isPasswordStylePrompt separates passwords from passphrases and challenges", () => {
	assert.equal(isPasswordStylePrompt("user@host's password:"), true);
	assert.equal(isPasswordStylePrompt("Password:"), true);
	assert.equal(isPasswordStylePrompt(""), true); // Windows runner forwards no argv
	assert.equal(isPasswordStylePrompt("Enter passphrase for key '/home/u/.ssh/id_ed25519':"), false);
	assert.equal(isPasswordStylePrompt("Verification code:"), false);
	assert.equal(isPasswordStylePrompt("One-time token:"), false);
});

test("password prompts parse a sanitized user/host pair", () => {
	assert.deepEqual(parsePasswordPrompt("web@db.example.com's password:"), {
		user: "web",
		host: "db.example.com",
	});
	assert.deepEqual(parsePasswordPrompt("root@10.0.0.1's password: "), { user: "root", host: "10.0.0.1" });
	assert.deepEqual(parsePasswordPrompt("admin's password:"), { user: "admin" });
	// Server-controlled text must not pass through (no terminal escapes, no junk).
	assert.deepEqual(parsePasswordPrompt("\x1b[31mevil\x1b[0m's password:"), {});
	assert.deepEqual(parsePasswordPrompt("keyboard-interactive:"), {});
});

test("passwordAuth invocations swap BatchMode for a single password prompt", () => {
	const config = sessionConfig();
	const plain = buildSessionInvocation("web", config).args.join(" ");
	assert.match(plain, /BatchMode=yes/);
	assert.doesNotMatch(plain, /NumberOfPasswordPrompts/);

	const armed = buildSessionInvocation("web", config, true).args.join(" ");
	assert.match(armed, /NumberOfPasswordPrompts=1/);
	assert.doesNotMatch(armed, /BatchMode/);

	const muxed = buildSshInvocation("web", "pwd", config, true).args.join(" ");
	assert.match(muxed, /NumberOfPasswordPrompts=1/);
	assert.doesNotMatch(muxed, /BatchMode/);

	const muxPlain = buildSshInvocation("web", "pwd", config).args.join(" ");
	assert.match(muxPlain, /BatchMode=yes/);
});

test("broker answers a cached password over the pipe without leaking it in env", async () => {
	const broker = new AskpassBroker({});
	try {
		broker.passwords.set("web", "sekret-value");
		const env = await broker.pipeSpawnEnv("web");
		assert.ok(env);
		const result = await runAskpass(env, "user@web's password:");
		assert.equal(result.status, 0, `runner failed: ${result.stderr}`);
		assert.equal(result.stdout, "sekret-value\n");
		assert.ok(!result.stderr.includes("sekret"), "stderr must not echo the password");
	} finally {
		await broker.stop();
	}
});

test("broker cancels when there is no cached password and no prompt handler", async () => {
	// The UI gate is open (so the endpoint arms) but no handler is registered:
	// the broker must answer "canceled" rather than hang ssh.
	const broker = new AskpassBroker({ canPrompt: () => true });
	try {
		const env = await broker.pipeSpawnEnv("web");
		assert.ok(env, "endpoint still arms so ssh can fail fast");
		const result = await runAskpass(env, "user@web's password:");
		assert.equal(result.status, 1);
		assert.equal(result.stdout, "");
	} finally {
		await broker.stop();
	}
});

test("broker rejects requests with a wrong token", async () => {
	const broker = new AskpassBroker({});
	try {
		broker.passwords.set("web", "sekret-token");
		const env = await broker.pipeSpawnEnv("web");
		assert.ok(env);
		const forged = { ...env, PI_SSH_ASKPASS_TOKEN: env.PI_SSH_ASKPASS_TOKEN.slice(0, -2) + "xx" };
		const result = await runAskpass(forged, "user@web's password:");
		assert.equal(result.status, 1);
		assert.equal(result.stdout, "");
	} finally {
		await broker.stop();
	}
});

test("broker prompts through the handler, attributes the remote, and caches the answer", async () => {
	const seen = [];
	const broker = new AskpassBroker({
		canPrompt: () => true,
		prompt: async (info) => {
			seen.push(info);
			return "typed-secret";
		},
	});
	try {
		const env = await broker.pipeSpawnEnv("web");
		assert.ok(env);
		const result = await runAskpass(env, "deploy@web's password:");
		assert.equal(result.status, 0, `runner failed: ${result.stderr}`);
		assert.equal(result.stdout, "typed-secret\n");
		assert.deepEqual(
			seen.map((info) => ({ remote: info.remote, user: info.user, host: info.host })),
			[{ remote: "web", user: "deploy", host: "web" }],
		);
		// The answer is cached for reconnects and served without re-prompting.
		assert.equal(broker.has("web"), true);
		assert.equal(seen.length, 1);
		const second = await runAskpass(env, "deploy@web's password:");
		assert.equal(second.stdout, "typed-secret\n");
		assert.equal(seen.length, 1, "cached answer must not prompt again");
	} finally {
		await broker.stop();
	}
});

test("broker stop removes the runner files and closes the endpoint", async () => {
	const broker = new AskpassBroker({ canPrompt: () => true });
	const env = await broker.pipeSpawnEnv("web");
	assert.ok(env);
	const mainPath = env.PI_SSH_ASKPASS_MAIN;
	assert.ok(existsSync(mainPath));
	await broker.stop();
	assert.equal(existsSync(mainPath), false);
	const envAfter = await broker.pipeSpawnEnv("web");
	assert.ok(envAfter, "a restarted broker arms a fresh endpoint");
	assert.notEqual(envAfter.PI_SSH_ASKPASS_HANDLE, env.PI_SSH_ASKPASS_HANDLE);
	await broker.stop();
});

test("session transport enables password auth only when the provider provides env", async () => {
	setAskpassEnvProvider(undefined);
	const config = sessionConfig({ sshBinary: "no-such-ssh-binary" });
	const disarmed = [];
	const transportOff = new SessionTransport(config, {
		invocation: (_remote, _config, passwordAuth) => {
			disarmed.push(passwordAuth);
			return buildSessionInvocation("host1", config, passwordAuth);
		},
	});
	await assert.rejects(() => transportOff.exec("host1", "echo one"), /no-such-ssh-binary/);
	// The dead-channel retry may call the seam twice; it must never arm.
	assert.ok(disarmed.length >= 1);
	assert.ok(disarmed.every((value) => value === false));

	let seen;
	setAskpassEnvProvider(async () => ({ SSH_ASKPASS_REQUIRE: "force" }));
	try {
		const transportOn = new SessionTransport(config, {
			invocation: (_remote, _config, passwordAuth) => {
				seen = passwordAuth;
				return buildSessionInvocation("host2", config, passwordAuth);
			},
		});
		await assert.rejects(() => transportOn.exec("host2", "echo one"), /no-such-ssh-binary/);
		assert.equal(seen, true);
	} finally {
		setAskpassEnvProvider(undefined);
	}
});

test("provider errors are swallowed so they cannot reach spawn args or logs", async () => {
	setAskpassEnvProvider(async () => {
		throw new Error("provider boom");
	});
	try {
		const config = sessionConfig({ sshBinary: "no-such-ssh-binary" });
		let seen;
		const transport = new SessionTransport(config, {
			invocation: (_remote, _config, passwordAuth) => {
				seen = passwordAuth;
				return buildSessionInvocation("host3", config, passwordAuth);
			},
		});
		await assert.rejects(() => transport.exec("host3", "echo one"), /no-such-ssh-binary/);
		assert.equal(seen, false, "a failing provider must leave password auth disarmed");
	} finally {
		setAskpassEnvProvider(undefined);
	}
});

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("passphrase answers are relayed but never cached as the host password", async () => {
	const broker = new AskpassBroker({
		canPrompt: () => true,
		prompt: async () => "passphrase-secret",
	});
	try {
		const env = await broker.pipeSpawnEnv("web");
		assert.ok(env);
		const result = await runAskpass(env, "Enter passphrase for key '/home/u/.ssh/id_ed25519':");
		assert.equal(result.status, 0, `runner failed: ${result.stderr}`);
		assert.equal(result.stdout, "passphrase-secret\n");
		assert.equal(broker.has("web"), false, "a passphrase must not become the host password");
	} finally {
		await broker.stop();
	}
});

test("an answer arriving after the prompt timeout is still cached", async () => {
	const broker = new AskpassBroker({
		canPrompt: () => true,
		promptTimeoutMs: 80,
		prompt: async () => {
			await delay(250);
			return "late-secret";
		},
	});
	try {
		const env = await broker.pipeSpawnEnv("web");
		assert.ok(env);
		const result = await runAskpass(env, "user@web's password:");
		assert.equal(result.status, 1, "the lapsed request must be canceled for ssh");
		assert.equal(result.stdout, "");
		await delay(350);
		assert.equal(broker.passwords.get("web"), "late-secret", "late answer lands in the cache");
		const second = await runAskpass(env, "user@web's password:");
		assert.equal(second.status, 0);
		assert.equal(second.stdout, "late-secret\n");
	} finally {
		await broker.stop();
	}
});

test("concurrent connections for one remote share a single dialog", async () => {
	let prompts = 0;
	const broker = new AskpassBroker({
		canPrompt: () => true,
		prompt: async () => {
			prompts += 1;
			await delay(250);
			return "shared-secret";
		},
	});
	try {
		const env = await broker.pipeSpawnEnv("web");
		assert.ok(env);
		const [a, b] = await Promise.all([
			runAskpass(env, "user@web's password:"),
			runAskpass(env, "user@web's password:"),
		]);
		assert.equal(a.status, 0, `first runner failed: ${a.stderr}`);
		assert.equal(b.status, 0, `second runner failed: ${b.stderr}`);
		assert.equal(a.stdout, "shared-secret\n");
		assert.equal(b.stdout, "shared-secret\n");
		assert.equal(prompts, 1, "one dialog must serve both connections");
	} finally {
		await broker.stop();
	}
});

test("stop during startup does not resurrect a closed endpoint", async () => {
	const broker = new AskpassBroker({ canPrompt: () => true });
	const starting = broker.ensureStarted();
	await broker.stop();
	const handle = await starting;
	assert.equal(handle, null, "a start racing stop must not yield a live handle");
	const env = await broker.pipeSpawnEnv("web");
	if (env) {
		// If a fresh endpoint was armed it must be a new one, not the old handle.
		await broker.stop();
	}
});

test("windows runner relays the cached password without forwarding the prompt", async () => {
	// Mirrors the real ssh invocation on Windows: the .cmd does not forward
	// argv, so main.mjs sees an empty prompt but still gets the secret.
	const broker = new AskpassBroker({});
	try {
		broker.passwords.set("web", "no-args-secret");
		const env = await broker.pipeSpawnEnv("web");
		assert.ok(env);
		const result = await runAskpass(env); // no argv, like ssh via the .cmd
		assert.equal(result.status, 0, `runner failed: ${result.stderr}`);
		assert.equal(result.stdout, "no-args-secret\n");
	} finally {
		await broker.stop();
	}
});
