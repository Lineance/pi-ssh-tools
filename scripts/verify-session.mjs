#!/usr/bin/env node
// End-to-end check for the persistent SSH session channel.
//
//   node scripts/verify-session.mjs <host>[:/remote/dir]
//
// Opens ONE ssh connection, runs several commands through it, and reports per-call
// latency plus the connection count. Also exercises the `exec bash -se` path that
// ssh_bash uses (script delivered on stdin).
import { loadExtensionModule } from "../test/loader.mjs";

const mod = await loadExtensionModule();
const { PersistChannel } = await import("../channel.ts");
const { buildSessionInvocation, loadSshToolsConfig, shellQuote } = mod;

const target = process.argv[2];
if (!target) {
	console.error("usage: node scripts/verify-session.mjs <host>[:/remote/dir]");
	process.exit(2);
}
let remote = target;
let remoteDirArg;
const bracketed = target.match(/^(\[[^\]]+\])(?::(\/.*))?$/);
if (bracketed) {
	remote = bracketed[1];
	remoteDirArg = bracketed[2];
} else if (target.includes(":")) {
	const cut = target.indexOf(":");
	remote = target.slice(0, cut);
	remoteDirArg = target.slice(cut + 1);
}

const config = loadSshToolsConfig();
console.log(`transport : ${config.transport}`);
console.log(`host      : ${remote}`);
for (const warning of config.warnings) console.log(`warning   : ${warning}`);

const invocation = buildSessionInvocation(remote, config);
console.log(`channel   : ${invocation.program} ${invocation.args.slice(0, 4).join(" ")} ...`);
console.log();

const channel = new PersistChannel(
	{ program: invocation.program, args: invocation.args, label: remote },
	(line) => console.error(`[channel stderr] ${line}`),
);

const timed = async (label, script, options) => {
	const started = process.hrtime.bigint();
	const result = await channel.exec(script, options);
	const ms = Number(process.hrtime.bigint() - started) / 1e6;
	const firstLine = result.stdout.toString().trim().split("\n")[0] ?? "";
	console.log(`${label.padEnd(22)} ${ms.toFixed(1).padStart(7)}ms exit=${String(result.exitCode).padStart(3)} connections=${channel.connections}  ${firstLine}`);
	return { ...result, ms };
};

try {
	const connect = await timed("connect + pwd", "pwd");
	if (connect.exitCode !== 0) {
		console.error(connect.stderr.toString());
		process.exit(1);
	}
	if (remoteDirArg) {
		await timed("cd", `cd ${shellQuote(remoteDirArg)} && pwd`);
	}
	const samples = [];
	for (let i = 0; i < 5; i++) samples.push((await timed(`echo #${i + 1}`, "echo hi")).ms);
	const bashStyle = await timed("exec bash -se", "exec bash -se", { stdin: "echo from-stdin-script\npwd\n" });
	console.log(`exec bash -se output : ${JSON.stringify(bashStyle.stdout.toString().trim())}`);
	const streamed = [];
	await channel.exec("for i in 1 2 3; do echo tick$i; sleep 0.05; done", { onStdoutData: (data) => streamed.push(data.toString()) });
	console.log(`streamed chunks      : ${streamed.length} (first: ${JSON.stringify(streamed[0])})`);

	console.log();
	console.log(`connections opened   : ${channel.connections} (1 means every command reused the session)`);
	const sorted = [...samples].sort((a, b) => a - b);
	console.log(`latency after connect: min ${sorted[0].toFixed(1)} p50 ${sorted[2].toFixed(1)} max ${sorted.at(-1).toFixed(1)} ms`);
	console.log(`saved vs new connect : ~${(connect.ms - sorted[2]).toFixed(0)}ms per command`);
} finally {
	channel.close();
}
