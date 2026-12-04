import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { test } from "node:test";
import { CHANNEL_LOOP, PersistChannel } from "../channel.ts";

const candidates = [process.env.PI_TEST_BASH];
if (process.platform === "win32") {
	const found = spawnSync("where", ["bash"], { encoding: "utf8" });
	candidates.push(
		...(found.stdout ?? "")
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter((line) => line && !/System32|WindowsApps/i.test(line)),
	);
}
candidates.push("/bin/bash", "bash");
const bash = candidates.find((candidate) => candidate && spawnSync(candidate, ["-c", "true"]).status === 0) ?? "bash";
const probe = spawnSync(bash, ["-c", "command -v base64 >/dev/null && echo ok"], { encoding: "utf8" });
// Soft cancel needs fractional `read -t` polling whose timeout reports >128
// (bash 4+). macOS bash 3.2 reports 1 on timeout and 2 on fractional usage —
// both mean the loop degrades to foreground execution, so skip these tests.
const fractionalRead = spawnSync(
	bash,
	["-c", "IFS=' ' read -r -t 0.01 x < <(sleep 1); rc=$?; [ $rc -gt 128 ] && exit 0; exit 1"],
	{ encoding: "utf8" },
).status === 0;
const cancelSkip = fractionalRead ? false : `bash ${bash} lacks reliable fractional read -t; soft cancel degrades to foreground`;
if (probe.status !== 0) {
	test("channel", { skip: `no usable bash+base64 at ${bash}` }, () => {});
} else {
	const make = () => new PersistChannel({ program: bash, args: ["-c", CHANNEL_LOOP], label: "test-bash" });

	test("runs a command over one persistent process", async () => {
		const channel = make();
		try {
			const result = await channel.exec("echo hi");
			assert.equal(result.stdout.toString(), "hi\n");
			assert.equal(result.stderr.toString(), "");
			assert.equal(result.exitCode, 0);
			assert.equal(channel.connections, 1);
			// 6 iterations: enough to prove persistence. Keep the count low —
			// MSYS bash rounds read -t polls to ~1s and spawns cost ~200ms.
			for (let i = 0; i < 6; i++) {
				const again = await channel.exec(`echo run-${i}`);
				assert.equal(again.stdout.toString(), `run-${i}\n`);
			}
			assert.equal(channel.connections, 1, "must not reconnect between commands");
		} finally {
			channel.close();
		}
	});

	test("stdin is isolated from the protocol stream", async () => {
		const channel = make();
		try {
			const result = await channel.exec("cat", { stdin: "hello stdin\n" });
			assert.equal(result.stdout.toString(), "hello stdin\n");
			const next = await channel.exec("echo after");
			assert.equal(next.stdout.toString(), "after\n");
		} finally {
			channel.close();
		}
	});

	test("command reading stdin cannot eat the next request", async () => {
		const channel = make();
		try {
			const result = await channel.exec("read -r line || true; echo got:$line");
			assert.equal(result.stdout.toString(), "got:\n");
			assert.equal((await channel.exec("echo next")).stdout.toString(), "next\n");
		} finally {
			channel.close();
		}
	});

	test("exit codes and stderr stay separate", async () => {
		const channel = make();
		try {
			const result = await channel.exec("echo out; echo err >&2; exit 7");
			assert.equal(result.exitCode, 7);
			assert.equal(result.stdout.toString(), "out\n");
			assert.equal(result.stderr.toString(), "err\n");
			assert.equal((await channel.exec("echo ok")).exitCode, 0);
		} finally {
			channel.close();
		}
	});

	test("large and binary output survives framing", async () => {
		const channel = make();
		try {
			const big = await channel.exec("head -c 200000 /dev/zero | tr '\\0' x");
			assert.equal(big.stdout.length, 200000);
			const binary = await channel.exec("printf '\\x00\\x01\\x02\\xff\\n'");
			assert.deepEqual([...binary.stdout], [0x00, 0x01, 0x02, 0xff, 0x0a]);
			const marker = await channel.exec("printf '\\001c1:CODE:0\\001'");
			assert.equal(marker.stdout.toString(), "\u0001c1:CODE:0\u0001");
		} finally {
			channel.close();
		}
	});

	// stderr and stdin must survive as raw bytes: the ERR frame carries base64 on
	// the wire, so non-UTF-8 sequences must not be mangled by any text roundtrip.
	test("binary stderr and binary stdin are byte-exact", async () => {
		const channel = make();
		try {
			const err = await channel.exec("printf '\\x00\\x01\\x02\\xff\\xfe' >&2");
			assert.deepEqual([...err.stderr], [0x00, 0x01, 0x02, 0xff, 0xfe]);
			const inOut = await channel.exec("cat", { stdin: Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x80]) });
			assert.deepEqual([...inOut.stdout], [0x00, 0x01, 0xff, 0xfe, 0x80]);
		} finally {
			channel.close();
		}
	});

test("channel temp files and child output files are private", async () => {
		const channel = make();
		try {
			const umask = await channel.exec("umask");
			assert.equal(umask.stdout.toString().trim(), "0077");
			const created = await channel.exec(
				'f="${TMPDIR:-/tmp}/pi-umask-probe-$$"; : > "$f"; printf %s "$(stat -c %a "$f" 2>/dev/null || stat -f %Lp "$f")"; rm -f "$f"',
			);
			assert.equal(created.stdout.toString().trim(), "600");
		} finally {
			channel.close();
		}
	});

	test("queued calls do not interleave", async () => {
		const channel = make();
		try {
			const results = await Promise.all(
				[1, 2, 3, 4, 5].map((n) => channel.exec(`sleep 0.05; echo n${n}`)),
			);
			assert.deepEqual(
				results.map((r) => r.stdout.toString().trim()),
				["n1", "n2", "n3", "n4", "n5"],
			);
			assert.equal(channel.connections, 1);
		} finally {
			channel.close();
		}
	});

	// Cancel (timeout/abort) no longer tears the connection down: the KILL frame
	// stops the remote command and the channel keeps serving the next request.
	// The shortened grace makes a broken KILL path fail these tests: without a
	// timely CODE frame the escalation would tear the channel down instead.
	test("timeout cancels the command and keeps the channel alive", { skip: cancelSkip }, async () => {
		const previousGrace = PersistChannel.cancelGraceMs;
		PersistChannel.cancelGraceMs = 2000;
		const channel = make();
		try {
			await assert.rejects(() => channel.exec("sleep 3", { timeoutSeconds: 0.3 }), /timeout/);
			assert.equal(channel.alive, true, "channel survives the timeout");
			assert.equal(channel.connections, 1, "no reconnect happened");
			const recovered = await channel.exec("echo back");
			assert.equal(recovered.stdout.toString(), "back\n");
			assert.equal(channel.connections, 1);
		} finally {
			PersistChannel.cancelGraceMs = previousGrace;
			channel.close();
		}
	});

	test("abort cancels the command and keeps the channel alive", { skip: cancelSkip }, async () => {
		const previousGrace = PersistChannel.cancelGraceMs;
		PersistChannel.cancelGraceMs = 2000;
		const channel = make();
		try {
			const controller = new AbortController();
			const pending = channel.exec("sleep 3", { signal: controller.signal });
			setTimeout(() => controller.abort(), 150);
			await assert.rejects(() => pending, /aborted/);
			assert.equal(channel.alive, true);
			assert.equal(channel.connections, 1);
			const next = await channel.exec("echo after-abort");
			assert.equal(next.stdout.toString(), "after-abort\n");
		} finally {
			PersistChannel.cancelGraceMs = previousGrace;
			channel.close();
		}
	});

	// A remote loop without KILL support never confirms the cancel; after the
	// grace window the channel is torn down so the command cannot linger.
	test("unconfirmed cancel escalates to tearing the channel down", { skip: cancelSkip }, async () => {
		const legacyLoop = [
			'd="$(mktemp -d)"',
			"trap 'rm -rf \"$d\"' EXIT",
			"while IFS=' ' read -r tag tok stdb64 scriptb64; do",
			'  [ "$tag" = RUN ] || continue',
			'  printf %s "$scriptb64" | base64 -d > "$d/fake-$tok.sh" 2>/dev/null || continue',
			'  printf "\\001%s:START\\001" "$tok"',
			'  bash "$d/fake-$tok.sh"',
			'  code=$?',
			'  printf "\\001%s:CODE:%s\\001" "$tok" "$code"',
			'  printf "\\001%s:ERR:\\001" "$tok"',
			'  rm -f "$d/fake-$tok.sh"',
			"done",
		].join("\n");
		const previousGrace = PersistChannel.cancelGraceMs;
		PersistChannel.cancelGraceMs = 400;
		const channel = new PersistChannel({ program: bash, args: ["-c", legacyLoop], label: "legacy" });
		try {
			await assert.rejects(() => channel.exec("sleep 5", { timeoutSeconds: 0.2 }), /timeout/);
			await new Promise((resolve) => setTimeout(resolve, 700));
			assert.equal(channel.alive, false, "grace escalation killed the channel");
			assert.equal(channel.connections, 1);
			const recovered = await channel.exec("echo back");
			assert.equal(recovered.stdout.toString(), "back\n");
			assert.equal(channel.connections, 2);
		} finally {
			PersistChannel.cancelGraceMs = previousGrace;
			channel.close();
		}
	});

	// Regression: phase 0 used to drop the whole buffer when the START marker did
	// not match, destroying a marker split across two network reads -> the request
	// hung forever.
	test("START marker split across chunk boundaries still resolves", async () => {
		const SOH = "\\001";
		const drip = [
			"while IFS=' ' read -r tag tok stdb64 scriptb64; do",
			'  [ "$tag" = RUN ] || continue',
			`  head=$(printf '${SOH}%s:START${SOH}' "$tok")`,
			// One write per byte forces the START marker to arrive in separate reads.
			'  for c in $(printf %s "$head" | fold -w1); do printf %s "$c"; sleep 0.005; done',
			`  printf '${SOH}%s:CODE:0${SOH}${SOH}%s:ERR:${SOH}' "$tok" "$tok"`,
			"done",
		].join("\n");
		const channel = new PersistChannel({ program: bash, args: ["-c", drip], label: "drip" });
		try {
			const result = await channel.exec("echo whatever");
			assert.equal(result.stdout.toString(), "");
			assert.equal(result.exitCode, 0);
			assert.equal(channel.connections, 1);
		} finally {
			channel.close();
		}
	});

	// Regression: an empty-string stdin used to encode as an empty base64 field;
	// the remote `read` collapses whitespace runs, shifting fields so the script
	// never ran while reporting success.
	test("empty stdin behaves like no stdin", async () => {
		const channel = make();
		try {
			const result = await channel.exec("cat; echo done", { stdin: "" });
			assert.equal(result.stdout.toString(), "done\n");
			assert.equal(result.exitCode, 0);
			assert.equal((await channel.exec("echo after")).stdout.toString(), "after\n");
		} finally {
			channel.close();
		}
	});

	// Regression: any stderr text (login banners, MOTD) used to reject the
	// in-flight request via the stderr handler.
	test("login banner on stderr does not fail an in-flight request", async () => {
		const bannerLoop = `echo "*** legal banner: all activity monitored ***" >&2\n${CHANNEL_LOOP}`;
		const channel = new PersistChannel({ program: bash, args: ["-c", bannerLoop], label: "banner" });
		try {
			const result = await channel.exec("echo first");
			assert.equal(result.stdout.toString(), "first\n");
			assert.equal(result.exitCode, 0);
			assert.equal((await channel.exec("echo second")).stdout.toString(), "second\n");
		} finally {
			channel.close();
		}
	});

	// Regression: the close handler of a killed child nulled the replacement
	// child and failed its pending request, so the first call after a
	// timeout/abort failed and leaked an extra connection.
	test("stale close from a killed child cannot kill the replacement", { skip: cancelSkip }, async () => {
		const channel = make();
		try {
			await channel.exec("echo warmup");
			const dead = channel.child;
			// Attach the close listener before killing: on Linux the close event can
			// fire before the replacement is even issued (writer death closes the
			// pipes immediately), so a once-listener attached later hangs forever.
			const deadClosed = new Promise((resolve) => dead.once("close", resolve));
			await new Promise((resolve) => {
				dead.once("exit", resolve);
				dead.kill();
			});
			const inFlight = channel.exec("echo after-kill");
			// Give the stale close handler time to fire while exec2 is in flight,
			// but never block on it (some platforms deliver close much later).
			await Promise.race([deadClosed, new Promise((resolve) => setTimeout(resolve, 500))]);
			const result = await inFlight;
			assert.equal(result.stdout.toString(), "after-kill\n");
			assert.equal(channel.connections, 2);
			assert.equal(channel.alive, true);
			assert.equal((await channel.exec("echo second")).stdout.toString(), "second\n");
		} finally {
			channel.close();
		}
	});
}
