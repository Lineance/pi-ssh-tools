#!/usr/bin/env node
// End-to-end check for connection reuse.
//
//   node scripts/verify-mux.mjs <host> [remote-dir]
//
// Runs the same remote command twice through the configured transport, then asks
// the master socket whether both calls shared one connection, prints the timing,
// and closes the master again. Requires the native transport (ControlMaster) and
// the host to be reachable non-interactively (keys + known_hosts) from the ssh
// client selected in ~/.pi/ssh-tools.json.
import { spawn } from "node:child_process";
import { loadExtensionModule } from "../test/loader.mjs";

const { buildSshControlInvocation, buildSshInvocation, loadSshToolsConfig, shellQuote } = await loadExtensionModule();

const host = process.argv[2];
const remoteDir = process.argv[3];
if (!host) {
	console.error("usage: node scripts/verify-mux.mjs <host> [remote-dir]");
	process.exit(2);
}

const config = loadSshToolsConfig();
const remote = remoteDir ? `${host}` : host;
const command = remoteDir ? `cd ${shellQuote(remoteDir)} && pwd` : "pwd";

function run(invocation) {
	return new Promise((resolve) => {
		const started = process.hrtime.bigint();
		const child = spawn(invocation.program, invocation.args, { stdio: ["ignore", "pipe", "pipe"] });
		const out = [];
		const err = [];
		child.stdout.on("data", (d) => out.push(d));
		child.stderr.on("data", (d) => err.push(d));
		child.on("close", (code) =>
			resolve({
				code,
				ms: Number(process.hrtime.bigint() - started) / 1e6,
				stdout: Buffer.concat(out).toString("utf8").trim(),
				stderr: Buffer.concat(err).toString("utf8").trim(),
			}),
		);
	});
}

console.log("transport:", config.transport, config.wslDistro ?? "");
console.log("multiplex:", config.multiplex, `controlPath=${config.controlPath}`, `persist=${config.controlPersist}`);
for (const warning of config.warnings) console.log("warning:", warning);
console.log();

const first = await run(buildSshInvocation(remote, command, config));
console.log(`call #1 ${first.ms.toFixed(0)}ms exit=${first.code} out=${first.stdout.split("\n")[0]}`);
if (first.code !== 0) console.log(first.stderr.split("\n").slice(0, 3).join("\n"));

const second = await run(buildSshInvocation(remote, command, config));
console.log(`call #2 ${second.ms.toFixed(0)}ms exit=${second.code} out=${second.stdout.split("\n")[0]}`);

const check = await run(buildSshControlInvocation(remote, "check", config));
console.log(`master check exit=${check.code} ${check.stderr || check.stdout}`);

const stop = await run(buildSshControlInvocation(remote, "exit", config));
console.log(`master exit  exit=${stop.code} ${stop.stderr || stop.stdout}`.trimEnd());

const saved = first.ms - second.ms;
console.log();
console.log(
	saved > 0
		? `reuse saved ${saved.toFixed(0)}ms on the second call (${((saved / first.ms) * 100).toFixed(0)}%)`
		: "second call was not faster - check whether multiplexing is actually active",
);
