#!/usr/bin/env node
// Prototype benchmark: one long-lived `wsl.exe ... bash` channel vs one wsl.exe spawn per call.
import { spawn } from "node:child_process";

const DISTRO = process.argv[2] ?? "Ubuntu-24.04";

const LOOP = [
	"mkdir -p /tmp/pi-ch",
	"while IFS=' ' read -r tag tok std b64; do",
	'[ "$tag" = RUN ] || continue',
	'f=/tmp/pi-ch/$tok',
	'printf %s "$b64" | base64 -d > $f.sh',
	'if [ "$std" = - ]; then : > $f.in; else printf %s "$std" | base64 -d > $f.in; fi',
	"printf '\\001%s:START\\001' \"$tok\"",
	'bash $f.sh < $f.in 2> $f.err',
	"c=$?",
	"printf '\\001%s:CODE:%s\\001' \"$tok\" \"$c\"",
	"printf '\\001%s:ERR:%s\\001' \"$tok\" \"$(base64 -w0 < $f.err)\"",
	"rm -f $f.sh $f.in $f.err",
	"done",
].join("\n");

const SOH = "\u0001";

class Channel {
	constructor() {
		this.child = spawn("wsl.exe", ["-d", DISTRO, "--exec", "bash", "-c", LOOP], {
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		this.buf = Buffer.alloc(0);
		this.pending = null;
		this.seq = 0;
		this.child.stdout.on("data", (d) => this.#onData(d));
		this.child.stderr.on("data", (d) => process.stderr.write(`[channel stderr] ${d}`));
		this.child.on("close", (code) => {
			if (this.pending) this.pending.reject(new Error(`channel closed (${code})`));
			this.pending = null;
		});
	}

	run(script, stdin) {
		const tok = `t${++this.seq}`;
		const line = `RUN ${tok} ${stdin ? Buffer.from(stdin).toString("base64") : "-"} ${Buffer.from(script).toString("base64")}\n`;
		return new Promise((resolve, reject) => {
			this.pending = { tok, resolve, reject, out: [], err: Buffer.alloc(0), code: null, phase: 0 };
			this.child.stdin.write(line);
		});
	}

	#onData(chunk) {
		this.buf = Buffer.concat([this.buf, chunk]);
		const p = this.pending;
		if (!p) return;
		const startTok = Buffer.from(`${SOH}${p.tok}:START${SOH}`);
		const codeTok = Buffer.from(`${SOH}${p.tok}:CODE:`);
		const errTok = Buffer.from(`${SOH}${p.tok}:ERR:`);
		for (;;) {
			if (p.phase === 0) {
				const i = this.buf.indexOf(startTok);
				if (i < 0) return;
				this.buf = this.buf.subarray(i + startTok.length);
				p.phase = 1;
				continue;
			}
			if (p.phase === 1) {
				const i = this.buf.indexOf(codeTok);
				if (i < 0) {
					// everything is stdout, but keep the tail in case the marker straddles chunks
					const keep = codeTok.length;
					if (this.buf.length > keep) {
						p.out.push(this.buf.subarray(0, this.buf.length - keep));
						this.buf = this.buf.subarray(this.buf.length - keep);
					}
					return;
				}
				p.out.push(this.buf.subarray(0, i));
				this.buf = this.buf.subarray(i + codeTok.length);
				p.phase = 2;
				continue;
			}
			if (p.phase === 2) {
				const end = this.buf.indexOf(SOH);
				if (end < 0) return;
				p.code = Number(this.buf.subarray(0, end).toString("utf8"));
				this.buf = this.buf.subarray(end + 1);
				p.phase = 3;
				continue;
			}
			if (p.phase === 3) {
				const i = this.buf.indexOf(errTok);
				if (i < 0) return;
				this.buf = this.buf.subarray(i + errTok.length);
				p.phase = 4;
				continue;
			}
			if (p.phase === 4) {
				const end = this.buf.indexOf(SOH);
				if (end < 0) return;
				p.err = Buffer.from(this.buf.subarray(0, end).toString("utf8"), "base64");
				this.buf = this.buf.subarray(end + 1);
				this.pending = null;
				p.resolve({ stdout: Buffer.concat(p.out), stderr: p.err, exitCode: p.code });
				return;
			}
		}
	}

	close() {
		try {
			this.child.stdin.end();
			this.child.kill();
		} catch {}
	}
}

const once = (args) =>
	new Promise((resolve) => {
		const t0 = process.hrtime.bigint();
		const c = spawn("wsl.exe", args, { stdio: ["ignore", "pipe", "pipe"] });
		const out = [];
		const err = [];
		c.stdout.on("data", (d) => out.push(d));
		c.stderr.on("data", (d) => err.push(d));
		c.on("close", (code) =>
			resolve({
				ms: Number(process.hrtime.bigint() - t0) / 1e6,
				code,
				out: Buffer.concat(out).toString("utf8"),
				err: Buffer.concat(err).toString("utf8"),
			}),
		);
	});

const stats = (xs) => {
	const s = [...xs].sort((a, b) => a - b);
	return `min ${s[0].toFixed(1)} p50 ${s[Math.floor(s.length / 2)].toFixed(1)} max ${s.at(-1).toFixed(1)} ms`;
};

// --- baseline: one wsl.exe per call
const base = [];
for (let i = 0; i < 5; i++) base.push((await once(["-d", DISTRO, "--exec", "true"])).ms);
console.log(`wsl.exe per call     : ${stats(base)}`);

// --- persistent channel
const ch = new Channel();
await ch.run("true"); // warm up
const warm = [];
for (let i = 0; i < 20; i++) {
	const t0 = process.hrtime.bigint();
	await ch.run("echo hi");
	warm.push(Number(process.hrtime.bigint() - t0) / 1e6);
}
console.log(`channel echo hi      : ${stats(warm)}`);

const pwd = [];
for (let i = 0; i < 10; i++) {
	const t0 = process.hrtime.bigint();
	await ch.run("pwd");
	pwd.push(Number(process.hrtime.bigint() - t0) / 1e6);
}
console.log(`channel pwd          : ${stats(pwd)}`);

const big = await ch.run("head -c 200000 /dev/zero | tr '\\0' 'x'");
console.log(`channel 200KB stdout : ${big.stdout.length} bytes`);

const echoed = await ch.run("cat", "hello stdin\n");
console.log(`channel stdin echo   : ${JSON.stringify(echoed.stdout.toString())}`);

const failed = await ch.run("echo out; echo err >&2; exit 7");
console.log(`channel failure      : exit=${failed.exitCode} out=${JSON.stringify(failed.stdout.toString())} err=${JSON.stringify(failed.stderr.toString())}`);

const binary = await ch.run("printf '\\x00\\x01\\x02\\xff'");
console.log(`channel binary       : ${[...binary.stdout].map((b) => b.toString(16)).join(" ")}`);

// keepalive check: does the channel survive a long-running command?
const slow = await ch.run("sleep 1; echo done");
console.log(`channel sleep 1      : ${JSON.stringify(slow.stdout.toString())}`);

ch.close();
