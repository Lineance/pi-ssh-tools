// jiti loader for the extension. pi provides @earendil-works/* as virtual modules
// at runtime; outside pi we map them to local stubs so the module can be imported.
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const agentNpm = process.env.PI_AGENT_NPM ?? join(homedir(), ".pi", "agent", "npm");

/**
 * Resolves jiti from the local pi install when present (same version the pi
 * runtime uses); otherwise from a project-local `npm install --no-save jiti`
 * performed by the CI workflow.
 */
async function resolveCreateJiti() {
	if (existsSync(agentNpm)) {
		try {
			return createRequire(join(agentNpm, "package.json"))("jiti").createJiti;
		} catch {
			// fall through to the project-local copy
		}
	}
	const { createJiti } = await import("jiti");
	return createJiti;
}

const here = import.meta.dirname;

export const extensionEntry = pathToFileURL(join(here, "..", "index.ts")).href;

/** Finds a usable bash+base64 pair for channel tests (skips WSL launcher on Windows). */
export function discoverBash() {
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
	const usable = candidates.find(
		(candidate) =>
			candidate &&
			spawnSync(candidate, ["-c", "true"], { encoding: "utf8" }).status === 0 &&
			spawnSync(candidate, ["-c", "command -v base64 >/dev/null && echo ok"], { encoding: "utf8" }).status === 0,
	);
	return usable ?? "bash";
}

export async function loadExtensionModule() {
	const createJiti = await resolveCreateJiti();
	const jiti = createJiti(import.meta.filename, {
		moduleCache: false,
		fsCache: false,
		alias: {
			"@earendil-works/pi-coding-agent": join(here, "stub-pi-coding-agent.ts"),
			"@earendil-works/pi-tui": join(here, "stub-pi-tui.ts"),
			typebox: join(here, "stub-typebox.ts"),
		},
	});
	return jiti.import(extensionEntry);
}
