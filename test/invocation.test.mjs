import assert from "node:assert/strict";
import { join, posix } from "node:path";
import { test } from "node:test";
import { loadExtensionModule } from "./loader.mjs";

const mod = await loadExtensionModule();
const { buildSessionInvocation, buildSshControlInvocation, buildSshInvocation, normalizeTargetArg, parseSshToolsConfig } = mod;

const baseConfig = {
	transport: "native",
	sshBinary: "ssh",
	multiplex: true,
	controlPath: "/tmp/pi-ssh-mux/%C",
	controlPersist: "10m",
	serverAliveInterval: 30,
	serverAliveCountMax: 3,
	connectTimeout: 10,
	batchMode: true,
	acceptNewHostKey: true,
	warnings: [],
};

test("native transport calls ssh directly", () => {
	const call = buildSshInvocation("ppu", "pwd", baseConfig);
	assert.equal(call.program, "ssh");
	assert.deepEqual(call.args.slice(-2), ["ppu", "pwd"]);
});

test("multiplexing passes one control socket per host", () => {
	const args = buildSshInvocation("ppu", "pwd", baseConfig).args.join(" ");
	assert.match(args, /ControlMaster=auto/);
	assert.match(args, /ControlPath=\/tmp\/pi-ssh-mux\/%C/);
	assert.match(args, /ControlPersist=10m/);
	assert.match(args, /ServerAliveInterval=30/);
	assert.match(args, /BatchMode=yes/);
	assert.match(args, /ConnectTimeout=10/);
	assert.match(args, /StrictHostKeyChecking=accept-new/);
});

test("mux off means no control options", () => {
	const args = buildSshInvocation("ppu", "pwd", { ...baseConfig, multiplex: false }).args.join(" ");
	assert.doesNotMatch(args, /ControlMaster|ControlPath|ControlPersist/);
});

test("native transport calls ssh directly", () => {
	const call = buildSshInvocation("ppu", "pwd", { ...baseConfig, transport: "native" });
	assert.equal(call.program, "ssh");
	assert.deepEqual(call.args.slice(-2), ["ppu", "pwd"]);
	assert.ok(call.args.includes("ControlMaster=auto"));
});

test("control operations pass -O and the same ControlPath", () => {
	const check = buildSshControlInvocation("ppu", "check", baseConfig);
	assert.equal(check.program, "ssh");
	assert.deepEqual(check.args.slice(0, 4), ["-O", "check", "-o", "ControlPath=/tmp/pi-ssh-mux/%C"]);
	assert.equal(check.args.at(-1), "ppu");
	assert.equal(buildSshControlInvocation("ppu", "exit", baseConfig).args[1], "exit");
});

test("env override selects native transport and mux", () => {
	const native = parseSshToolsConfig({}, { PI_SSH_TRANSPORT: "native", PI_SSH_MUX: "0" });
	assert.equal(native.transport, "native");
	assert.equal(native.multiplex, false);
});

test("removed wsl transport maps to wsl-session and warns", () => {
	const wsl = parseSshToolsConfig({}, { PI_SSH_TRANSPORT: "wsl", PI_SSH_WSL_DISTRO: "Debian", PI_SSH_MUX: "1" });
	assert.ok(
		wsl.warnings.some((w) => /transport "wsl" was removed; using wsl-session/.test(w)),
		"removed transport surfaces a migration warning",
	);
	if (process.platform === "win32") {
		assert.equal(wsl.transport, "wsl-session");
		assert.equal(wsl.wslDistro, "Debian", "wslDistro survives the migration");
	} else {
		assert.equal(wsl.transport, "ssh-session", "off Windows the wsl.exe guard falls back");
	}
	assert.equal(wsl.multiplex, false, "the wsl-session fallback never multiplexes");

	const custom = parseSshToolsConfig({}, { PI_SSH_TRANSPORT: "wsl", PI_SSH_CONTROL_PATH: "/run/x/%C" });
	assert.equal(custom.controlPath, "/run/x/%C");
});

test("legacy transport aliases warn and resolve to ssh-session", () => {
	for (const alias of ["auto", "session"]) {
		const config = parseSshToolsConfig({ transport: alias }, {});
		assert.equal(config.transport, "ssh-session", `alias ${alias} still selects the default`);
		assert.ok(
			config.warnings.some((w) => new RegExp(`transport "${alias}" is a legacy alias`).test(w)),
			`alias ${alias} surfaces a warning`,
		);
	}
	// An unset transport stays silent: it is the default, not a legacy alias.
	const unset = parseSshToolsConfig({}, {});
	assert.equal(unset.transport, "ssh-session");
	assert.equal(unset.warnings.length, 0);
	const emptyEnv = parseSshToolsConfig({}, { PI_SSH_TRANSPORT: "" });
	assert.equal(emptyEnv.transport, "ssh-session");
	assert.equal(emptyEnv.warnings.length, 0);
});

test("unknown transport values warn and use ssh-session", () => {
	const config = parseSshToolsConfig({ transport: "telnet" }, {});
	assert.equal(config.transport, "ssh-session");
	assert.ok(config.warnings.some((w) => /unknown transport "telnet"/.test(w)));
});

test("auto transport uses one long-lived ssh session", () => {
	const config = parseSshToolsConfig({}, { PI_SSH_TRANSPORT: "" });
	assert.equal(config.transport, "ssh-session");
	assert.equal(config.multiplex, false);

	const session = buildSessionInvocation("ppu", config);
	assert.equal(session.program, "ssh");
	assert.equal(session.args[0], "-T");
	assert.ok(session.args.includes("BatchMode=yes"));
	assert.deepEqual(session.args.slice(-2, -1), ["ppu"]);
	const remoteCommand = session.args.at(-1);
	assert.match(remoteCommand, /^umask 077; d="\$HOME\/\.cache\/pi-channel"; mkdir -p -- "\$d"/);
	assert.match(remoteCommand, /chmod 700 -- "\$d" && \[ -O "\$d" \]/);
	assert.match(remoteCommand, /chmod 600 -- "\$d\/loop\.sh"/);
	assert.match(remoteCommand, /exec bash --noprofile --norc "\$d\/loop\.sh"/);
	assert.ok(session.args.includes("ServerAliveInterval=30"));
});

test("unsafe sessionDir/sessionShell values fall back to defaults", () => {
	const config = parseSshToolsConfig({}, { PI_SSH_TRANSPORT: "ssh-session" });
	assert.equal(config.sessionDir, "$HOME/.cache/pi-channel");
	assert.equal(config.sessionShell, "bash");

	// sessionDir is interpolated into a remote shell command; quotes, $(), backticks
	// and newlines must never reach it. Route hostile values through the production
	// parser so SAFE_SESSION_DIR regressions fail here, not on a real remote.
	for (const hostile of [
		'/tmp"; rm -rf ~; "',
		"/tmp/$(id)/x",
		"/tmp/`id`/x",
		"/tmp/a b",
		"/tmp/a\nb",
		"${HOME",
	]) {
		const derived = parseSshToolsConfig({ sessionDir: hostile }, {}).sessionDir;
		assert.equal(derived, "$HOME/.cache/pi-channel", `hostile sessionDir ${hostile} must be rejected`);
	}
	// A leading tilde is normalized to $HOME instead of silently landing in a
	// literal "~" directory on the remote (double quotes suppress tilde expansion).
	assert.equal(parseSshToolsConfig({ sessionDir: "~/pi" }, {}).sessionDir, "$HOME/pi");
});

test("ssh targets that look like options are refused", () => {
	const guard = (remote) => {
		if (remote.startsWith("-")) throw new Error("option injection");
		if (!/^[\w.@%:+\[\]-]+$/.test(remote)) throw new Error("unsupported characters");
	};
	assert.throws(() => guard("-oProxyCommand=calc"), /option injection/);
	assert.throws(() => guard("host; rm -rf /"), /unsupported characters/);
	assert.throws(() => guard("host name"), /unsupported characters/);
	assert.doesNotThrow(() => guard("user@host"));
	assert.doesNotThrow(() => guard("[2001:db8::1]"));
	assert.doesNotThrow(() => guard("smart-seu"));
});

test("session transport through wsl wraps ssh in wsl.exe", () => {
	const config = parseSshToolsConfig({}, { PI_SSH_TRANSPORT: "wsl-session", PI_SSH_WSL_DISTRO: "Ubuntu-24.04" });
	if (config.transport !== "wsl-session") {
		return;
	}
	const session = buildSessionInvocation("ppu", config);
	assert.equal(session.program, "wsl.exe");
	assert.deepEqual(session.args.slice(0, 6), ["-d", "Ubuntu-24.04", "--exec", "ssh", "-T", "-o"]);
});

test("session transports never inject ControlMaster options", () => {
	const config = parseSshToolsConfig({}, { PI_SSH_TRANSPORT: "ssh-session" });
	const args = buildSessionInvocation("ppu", config).args.join(" ");
	assert.doesNotMatch(args, /ControlMaster|ControlPath|ControlPersist/);
});

test("native transport on windows reports that mux is unavailable", () => {
	if (process.platform !== "win32") {
		return;
	}
	const native = parseSshToolsConfig({}, { PI_SSH_TRANSPORT: "native" });
	assert.equal(native.multiplex, false);
	assert.ok(native.warnings.some((w) => /ControlMaster/.test(w)));
});

test("control dir is derived from ControlPath without tokens", () => {
	// mirrors the private ensureControlDir() derivation
	const derive = (controlPath) => {
		const cut = Math.max(controlPath.lastIndexOf("/"), controlPath.lastIndexOf("\\"));
		return controlPath.slice(0, cut).replace(/%[A-Za-z%]/g, "");
	};
	assert.equal(derive("/tmp/pi-ssh-mux/%C"), "/tmp/pi-ssh-mux");
	assert.equal(derive("/tmp/pi-%r@%h-mux/%C"), "/tmp/pi-@-mux");
	assert.equal(derive(posix.join("/tmp", "pi-ssh-mux", "%C")), "/tmp/pi-ssh-mux");
});

test("non-bash sessionShell gets no bash-only flags", () => {
	const config = parseSshToolsConfig({}, { PI_SSH_TRANSPORT: "ssh-session" });
	const zshArgs = buildSessionInvocation("ppu", { ...config, sessionShell: "zsh" }).args.join(" ");
	assert.match(zshArgs, /exec zsh "\$d\/loop\.sh"/);
	assert.doesNotMatch(zshArgs, /--noprofile/);
	const bashArgs = buildSessionInvocation("ppu", { ...config, sessionShell: "/usr/bin/bash" }).args.join(" ");
	assert.match(bashArgs, /exec \/usr\/bin\/bash --noprofile --norc "\$d\/loop\.sh"/);
});

test("bracketed IPv6 targets parse host and remote dir", () => {
	assert.deepEqual(normalizeTargetArg("[2001:db8::1]", []), {
		name: "[2001:db8::1]",
		remote: "[2001:db8::1]",
		cwd: undefined,
	});
	assert.deepEqual(normalizeTargetArg("[2001:db8::1]:/var/log", []), {
		name: "[2001:db8::1]:/var/log",
		remote: "[2001:db8::1]",
		cwd: "/var/log",
	});
	assert.deepEqual(normalizeTargetArg("host:/srv", []), { name: "host:/srv", remote: "host", cwd: "/srv" });
	assert.deepEqual(normalizeTargetArg("host", []), { name: "host", remote: "host", cwd: undefined });
});

test("host overrides: exact match beats the global transport", () => {
	const raw = {
		transport: "native",
		hosts: { "host1": { transport: "ssh-session" } },
	};
	assert.equal(parseSshToolsConfig(raw, {}, "host1").transport, "ssh-session");
	assert.equal(parseSshToolsConfig(raw, {}, "other").transport, "native");
});

test("host overrides: prefix and catch-all patterns rank by specificity", () => {
	const raw = {
		hosts: {
			"*": { transport: "native" },
			"web*": { transport: "ssh-session" },
			"web-staging*": { transport: "wsl-session", wslDistro: "Ubuntu-24.04" },
		},
	};
	if (process.platform !== "win32") {
		// wsl-session falls back to ssh-session off Windows; assert after fallback.
		assert.equal(parseSshToolsConfig(raw, {}, "web-staging-1").transport, "ssh-session");
	} else {
		assert.equal(parseSshToolsConfig(raw, {}, "web-staging-1").transport, "wsl-session");
	}
	assert.equal(parseSshToolsConfig(raw, {}, "web-1").transport, "ssh-session");
	assert.equal(parseSshToolsConfig(raw, {}, "db-1").transport, "native");
	assert.ok(
		parseSshToolsConfig(raw, {}, "web-1").warnings.some((w) => /hosts\.web\* override applied/.test(w)),
		"matched override surfaces a warning",
	);
});

test("host overrides: exact beats longer prefixes and warns about unknown keys", () => {
	const raw = {
		hosts: {
			"web*": { transport: "native" },
			"web1": { transport: "ssh-session", sessionShell: "zsh", bogus: 1 },
		},
	};
	const config = parseSshToolsConfig(raw, {}, "web1");
	assert.equal(config.transport, "ssh-session");
	assert.equal(config.sessionShell, "zsh");
	assert.ok(config.warnings.some((w) => /hosts\.web1\.bogus is not a known option/.test(w)));
});

test("host overrides: pinned keys ignore env; unpinned keys still honor env", () => {
	const raw = {
		transport: "native",
		hosts: { "host1": { transport: "ssh-session" } },
	};
	const pinned = parseSshToolsConfig(raw, { PI_SSH_TRANSPORT: "wsl", PI_SSH_CONTROL_PATH: "/ pinned" }, "host1");
	assert.equal(pinned.transport, "ssh-session", "host pin beats env");
	assert.equal(pinned.controlPath, "/ pinned", "unpinned key still reads env");
	const unpinned = parseSshToolsConfig(raw, { PI_SSH_TRANSPORT: "wsl" }, "other");
	if (process.platform === "win32") {
		assert.equal(unpinned.transport, "wsl-session", "env beats global when no host entry");
	} else {
		// wsl (now wsl-session) requires wsl.exe: off Windows the transport falls back by design.
		assert.equal(unpinned.transport, "ssh-session", "wsl falls back off Windows");
	}
});

test("host overrides: pinned multiplex ignores PI_SSH_MUX", () => {
	const raw = { hosts: { "box": { transport: "native", multiplex: false } } };
	const config = parseSshToolsConfig(raw, { PI_SSH_MUX: "1" }, "box");
	assert.equal(config.multiplex, false, "host pin beats the env force");
	const forced = parseSshToolsConfig({ transport: "native" }, { PI_SSH_MUX: "1" }, "box");
	if (process.platform === "win32") {
		assert.equal(forced.multiplex, false, "Windows native ssh cannot multiplex");
		assert.ok(forced.warnings.some((w) => /no ControlMaster support/.test(w)), "env force enabled mux then hit the Windows guard");
	} else {
		assert.equal(forced.multiplex, true, "env force applies without a host pin");
	}
	assert.ok(
		!config.warnings.some((w) => /no ControlMaster support/.test(w)),
		"host pin never enabled mux, so no Windows guard warning",
	);
	const sessionPinned = parseSshToolsConfig(
		{ hosts: { "box": { multiplex: true } } },
		{ PI_SSH_MUX: "1" },
		"box",
	);
	assert.equal(sessionPinned.multiplex, false, "session transports never multiplex, host entry or not");
});

test("host overrides: malformed hosts values warn without breaking resolution", () => {
	const config = parseSshToolsConfig({ hosts: { bad: "not-an-object", ok: { connectTimeout: 5 } } }, {}, "ok");
	assert.equal(config.connectTimeout, 5);
	assert.ok(config.warnings.some((w) => /hosts\.bad must be an object/.test(w)));
	const broken = parseSshToolsConfig({ hosts: "nope" }, {}, "any");
	assert.ok(broken.warnings.some((w) => /hosts must be an object/.test(w)));
});

test("host overrides: absent remote skips host matching entirely", () => {
	const raw = { hosts: { "*": { transport: "native" } } };
	assert.equal(parseSshToolsConfig(raw, {}).transport, "ssh-session");
	assert.equal(parseSshToolsConfig(raw, {}).warnings.length, 0);
});
