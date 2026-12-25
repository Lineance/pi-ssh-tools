// Multi-session management: one SshSession per remote host, each owning its
// Transport and config snapshot. The manager keeps sessions alive across host
// switches so an agent can work on several hosts without tearing down
// connections, and it is the seam where host-specific configuration (P2) and
// test doubles plug in.
import {
	assertSafeRemote,
	createTransport,
	loadSshToolsConfig,
	type ExecResult,
	type SshToolsConfig,
	type Transport,
	type TransportExecOptions,
} from "./transport.ts";

export type SshProfile = {
	name: string;
	remote: string;
	cwd?: string;
};

export class SshSession {
	/** Follows the most recent profile that opened this remote. */
	id: string;
	remoteCwd: string;
	/** Replaced when the session is re-opened with changed transport config. */
	transport: Transport;
	config: SshToolsConfig;

	constructor(
		id: string,
		readonly remote: string,
		cwd: string,
		transport: Transport,
		config: SshToolsConfig,
	) {
		this.id = id;
		this.remoteCwd = cwd;
		this.transport = transport;
		this.config = config;
	}

	exec(command: string, options: TransportExecOptions = {}): Promise<ExecResult> {
		return this.transport.exec(this.remote, command, options);
	}

	/** Runs a command and rejects on non-zero exit; returns stdout. */
	async ok(command: string, options: TransportExecOptions = {}): Promise<Buffer> {
		const { stdout, stderr, exitCode } = await this.exec(command, options);
		if (exitCode !== 0) {
			const errorText = stderr.toString("utf8").trim() || stdout.toString("utf8").trim() || "unknown ssh error";
			throw new Error(`SSH failed (${exitCode}): ${errorText}`);
		}
		return stdout;
	}
}

export type SessionDeps = {
	/** Resolves the effective config for a host (P2 adds per-host merging). */
	loadConfig(remote: string): SshToolsConfig;
	/** Resolves the working directory for a fresh session. */
	resolveCwd(profile: SshProfile, transport: Transport): Promise<string>;
	createTransport(config: SshToolsConfig): Transport;
};

export const defaultSessionDeps: SessionDeps = {
	loadConfig: (remote) => loadSshToolsConfig(process.env, remote),
	resolveCwd: async (profile, transport) => {
		// Mux transports resolve ssh's own exit-255 failures instead of throwing;
		// without this check an auth failure would silently open a session with
		// an empty cwd instead of surfacing "Permission denied" to the caller.
		const { stdout, exitCode, stderr } = await transport.exec(profile.remote, "pwd");
		if (exitCode !== 0) {
			const detail =
				stderr.toString("utf8").trim() || stdout.toString("utf8").trim() || `pwd exited ${exitCode}`;
			throw new Error(`Could not resolve the remote working directory: ${detail.split("\n")[0]}`);
		}
		return stdout.toString("utf8").trim();
	},
	createTransport,
};

export type ClosedSession = { id: string; remote: string; message: string | null };

export class SshSessionManager {
	// Keyed by remote: the connection is the expensive resource; cwd is cheap
	// per-session state. Two profiles pointing at one host share the session.
	private readonly sessions = new Map<string, SshSession>();
	private activeSession: SshSession | null = null;
	/** In-flight opens per remote: concurrent /ssh for one host share a result
	 * instead of racing two transports (the loser would leak a live connection). */
	private readonly opening = new Map<string, Promise<{ session: SshSession; created: boolean }>>();

	constructor(private readonly deps: SessionDeps = defaultSessionDeps) {}

	get active(): SshSession | null {
		return this.activeSession;
	}

	list(): SshSession[] {
		return [...this.sessions.values()];
	}

	find(id: string): SshSession | null {
		return this.sessions.get(id) ?? this.list().find((s) => s.id === id) ?? null;
	}

	/**
	 * Opens a session to the profile's host (or re-resolves the existing one),
	 * then makes it active. Throws without changing any state if the host is
	 * unreachable or the cwd cannot be resolved — an already-open session keeps
	 * its transport, cwd, and identity in that case.
	 */
	async open(profile: SshProfile): Promise<{ session: SshSession; created: boolean }> {
		const inflight = this.opening.get(profile.remote);
		if (inflight) {
			return inflight;
		}
		const promise = this.doOpen(profile).finally(() => this.opening.delete(profile.remote));
		this.opening.set(profile.remote, promise);
		return promise;
	}

	private async doOpen(profile: SshProfile): Promise<{ session: SshSession; created: boolean }> {
		assertSafeRemote(profile.remote);
		const config = this.deps.loadConfig(profile.remote);
		const transport = this.deps.createTransport(config);
		await transport.prepare();

		// Expand a tilde cwd once, through the new transport, before any state
		// changes: everything below can then throw without leaving traces.
		let requestedCwd = profile.cwd?.trim() || undefined;
		if (requestedCwd && (requestedCwd === "~" || requestedCwd.startsWith("~/"))) {
			const { stdout } = await transport.exec(profile.remote, 'printf \'%s\\n\' "$HOME"');
			const home = stdout.toString("utf8").trim();
			if (!home.startsWith("/")) {
				throw new Error("Could not resolve the remote home directory.");
			}
			requestedCwd = `${home}${requestedCwd.slice(1)}`;
		}

		const existing = this.sessions.get(profile.remote);
		if (existing) {
			// Re-opening applies config changes. Resolve the new cwd first: if the
			// host became unreachable, the running session stays completely intact.
			const remoteCwd = requestedCwd ?? (await this.deps.resolveCwd(profile, transport));
			await existing.transport.dispose(existing.remote);
			existing.id = profile.name;
			existing.remoteCwd = remoteCwd;
			existing.transport = transport;
			existing.config = config;
			this.activeSession = existing;
			return { session: existing, created: false };
		}

		const remoteCwd = requestedCwd ?? (await this.deps.resolveCwd(profile, transport));
		const session = new SshSession(profile.name, profile.remote, remoteCwd, transport, config);
		this.sessions.set(profile.remote, session);
		this.activeSession = session;
		return { session, created: true };
	}

	/** Makes another open session active. Accepts the session id or its remote. */
	switch(id: string): SshSession {
		const session = this.find(id);
		if (!session) {
			const open = this.list().map((s) => s.id).join(", ") || "none";
			throw new Error(`No open SSH session ${JSON.stringify(id)} (open: ${open}).`);
		}
		this.activeSession = session;
		return session;
	}

	/**
	 * Closes one session (by id, remote, or the active one) or all of them.
	 * Returns what was closed; empty when nothing was open. After closing the
	 * active session, the oldest remaining one becomes active.
	 */
	async close(id?: string): Promise<ClosedSession[]> {
		const targets: SshSession[] =
			id === "all" ? this.list() : (id ? [this.require(id)] : this.activeSession ? [this.activeSession] : []);
		const closed: ClosedSession[] = [];
		for (const session of targets) {
			const message = await session.transport.dispose(session.remote);
			this.sessions.delete(session.remote);
			closed.push({ id: session.id, remote: session.remote, message });
			if (this.activeSession === session) {
				this.activeSession = null;
			}
		}
		if (!this.activeSession && this.sessions.size > 0) {
			this.activeSession = this.list()[0];
		}
		return closed;
	}

	private require(id: string): SshSession {
		const session = this.find(id);
		if (!session) {
			const open = this.list().map((s) => s.id).join(", ") || "none";
			throw new Error(`No open SSH session ${JSON.stringify(id)} (open: ${open}).`);
		}
		return session;
	}
}
