// Minimal stand-in for @earendil-works/pi-coding-agent so the extension can be
// unit tested outside pi. Unlike the real runtime, injected `operations` are
// actually invoked by execute() — otherwise ops-mapping bugs (path resolution,
// command quoting) stay invisible to the test suite.
export type ReadOperations = Record<string, unknown>;
export type WriteOperations = Record<string, unknown>;
export type EditOperations = Record<string, unknown>;
export type BashOperations = { exec: (...args: unknown[]) => Promise<{ exitCode: number | null }> };
export type ExtensionAPI = any;
export type ExtensionCommandContext = any;
export type ExtensionContext = any;

type ToolOptions = { operations?: Record<string, (...args: unknown[]) => unknown> };

// Drives exactly the operations each real tool definition exposes.
const RUNNERS: Record<string, (ops: Record<string, (...args: unknown[]) => unknown>, args: Record<string, unknown>) => Promise<unknown>> = {
	read: async (ops, args) => {
		await ops.access(args.path);
		await ops.detectImageMimeType?.(args.path);
		return ops.readFile(args.path);
	},
	write: async (ops, args) => {
		await ops.mkdir(args.path);
		return ops.writeFile(args.path, args.content ?? "");
	},
	edit: async (ops, args) => {
		await ops.writeFile(args.path, "replaced");
		await ops.access(args.path);
		return ops.readFile(args.path);
	},
	bash: (ops, args, cwd) => ops.exec(args.command ?? "true", cwd ?? ".", { onData: () => {} }),
};

const definition = (label: string) => (baseCwd: string, options?: ToolOptions) => ({
	parameters: {},
	prepareArguments: (args: unknown) => args,
	execute: async (_id: string, args: Record<string, unknown>) => {
		const operations = options?.operations;
		let output = `${label} stub`;
		if (operations) {
			const runner = RUNNERS[label];
			if (!runner) {
				throw new Error(`no ops runner for ${label}`);
			}
			// The real tool resolves the spawn cwd as ctx.cwd || baseCwd; the
			// extension always supplies ctx.cwd via withCwd, so pass the base.
			output = JSON.stringify(await runner(operations, args, baseCwd));
		}
		return { content: [{ type: "text", text: output }] };
	},
	renderResult: undefined,
});

export const createReadToolDefinition = definition("read");
export const createWriteToolDefinition = definition("write");
export const createEditToolDefinition = definition("edit");
export const createBashToolDefinition = definition("bash");
