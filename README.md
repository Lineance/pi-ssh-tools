# pi-ssh-tools — persistent SSH sessions for pi

A fork of [`@ogulcancelik/pi-ssh-tools`](https://github.com/ogulcancelik/pi-extensions)
(0.1.6) that keeps **one long-lived SSH connection per host**, works on
**Windows, Linux, and macOS**, and supports **multiple hosts in one session**.
Upstream source snapshot: `upstream/index-0.1.6.ts`, upstream README: `README.upstream.md`.

## Why this fork

Upstream opens **one SSH connection per tool call**. An agentic session easily
issues dozens of `ssh_read`/`ssh_bash` calls, which trips per-host connection or
auth rate limits (fail2ban, `MaxStartups`, cloud security-group rules).

This fork keeps the same tools and the same `/ssh` UX, but the connection model is
configurable, with **one long-lived SSH session as the default**:

| transport | connections to the host | per-call cost |
| --- | --- | --- |
| `ssh-session` (default) | **1 for the whole session** | ~2–10 ms (pipe write + remote fork) |
| `wsl-session` | 1 for the whole session | ~12 ms + wsl.exe only at connect |
| `wsl` | 1 via ControlMaster | ~340 ms (`wsl.exe` spawn) + mux client |
| `native` | 1 via ControlMaster (POSIX only) | ~1 ssh client fork + mux |
| `native` + `multiplex:false` | **1 per call** (upstream behaviour) | handshake every call |

`native` multiplexing is unavailable on Windows: the Windows OpenSSH client cannot
create unix control sockets, which is why the MUX transports route through WSL.

## Configuration

`~/.pi/ssh-tools.json` (all keys optional):

```json
{
  "transport": "ssh-session",
  "sessionDir": "$HOME/.cache/pi-channel",
  "sessionShell": "bash",
  "wslDistro": "Ubuntu-24.04",
  "connectTimeout": 10,
  "batchMode": true,
  "acceptNewHostKey": true,
  "multiplex": true,
  "controlPath": "/tmp/pi-ssh-mux/%C",
  "controlPersist": "10m",
  "serverAliveInterval": 30
}
```

`sessionShell` only runs the channel loop and must be a POSIX shell (bash flags
are added automatically for bash binaries). Commands themselves always execute
under `bash`, so bash is still required on the remote host.

Targets accept bracketed IPv6: `/ssh [2001:db8::1]:/remote/dir`.

### Per-host overrides

```json
{
  "transport": "ssh-session",
  "hosts": {
    "router":        { "transport": "ssh-session" },
    "legacy*":       { "transport": "wsl", "wslDistro": "Ubuntu-24.04" },
    "[2001:db8::1]": { "multiplex": false },
    "*":             { "connectTimeout": 5 }
  }
}
```

Every top-level option can be overridden per host. Matching: exact patterns beat
prefix patterns (`legacy*` also matches `legacy`), longer prefixes beat shorter
ones, `*` is the catch-all. Precedence per key: **hosts override > environment
variable > top-level > default** — a pinned key ignores `PI_SSH_*` entirely.
Matched overrides are announced in the session warnings, and unknown option
names inside a `hosts` entry are reported as warnings.

Environment overrides: `PI_SSH_TRANSPORT`, `PI_SSH_WSL_DISTRO`,
`PI_SSH_CONTROL_PATH`, `PI_SSH_MUX=0|1`.

## How the session channel works

`ssh -T <host> 'mkdir -p <sessionDir> && printf %s <loop> | base64 -d > loop.sh && exec bash --noprofile --norc loop.sh'`

The remote bash loop reads framed requests from stdin (`RUN <id> <b64 stdin> <b64 script>`),
decodes each request to a temp file and runs it as a **separate child shell** with
stdin redirected from a file. Consequences:

- A command that reads stdin (`cat`, `read`, an inner `ssh`) cannot swallow the protocol stream.
- Commands do not share shell state (cwd, variables); the extension keeps tracking the
  remote cwd explicitly, exactly like upstream.
- stdout is streamed through untouched (binary safe), stderr arrives separately.
- Requests are serialized; output produced while idle (background jobs) is discarded
  instead of corrupting the next response.
- Timeout/abort send a `KILL <id>` frame that stops the remote command while the
  connection stays up — one slow command no longer costs a reconnect. If the
  remote cannot confirm the cancel (loop without KILL support, SIGTERM ignored),
  the client falls back to tearing the channel down after a grace window.
- A channel that dies on its own (network drop, remote reboot) reconnects on the
  next command with exponential backoff (1s → 30s cap) between attempts, and
  failing fast instead of hammering the host; idle sessions send a `:` probe
  every `serverAliveInterval` seconds so a dead channel is noticed early.

## Multiple sessions

Sessions are keyed by remote host and stay connected while you work on another
host. `/ssh <host>` opens a session once and afterwards only switches the active
one — switching never tears down connections.

- The four `ssh_*` tools always target the **active** session.
- The model can switch mid-turn with the `ssh_switch` tool (`{ "host": "<id>" }`).
- `transport` (and every other option) is snapshotted per session at open time.
  Apply config edits to a running session with `/ssh reopen <host>`.

## Commands and status

```
/ssh                     # pick a host from ~/.ssh/config (open sessions marked)
/ssh <host>[:/remote/dir]
/ssh reopen <host>       # re-resolve config and restart that session
/ssh status              # all sessions: transport, connection state, diagnostics
/ssh off                 # close the active session
/ssh off <host>          # close one session
/ssh off all             # close everything
```

The status bar shows `* id:/cwd [sess]` for the active session and
`id:/cwd [sess-]` for idle ones; `[mux]`/`[mux-]` mark ControlMaster transports.

## Platforms

| platform        | transports available                        |
| --------------- | ------------------------------------------- |
| Windows         | `ssh-session`, `wsl-session`¹, `wsl`¹, `native` (no mux) |
| Linux / macOS   | `ssh-session`, `native` (mux via ControlMaster) |

¹ requires `wsl.exe`; requesting them elsewhere falls back to `ssh-session`
with a warning. The plugin itself is pure Node — no platform-specific
dependencies.

## Tests

Requires Node ≥ 22 on the machine running pi.

```bash
npm test                                   # 73 unit/integration tests (channel protocol, transports, sessions, /ssh)
node scripts/verify-session.mjs <host>     # real host: per-call latency + connection count
node scripts/verify-mux.mjs <host>         # ControlMaster transports
node scripts/bench-channel.mjs Ubuntu-24.04  # wsl.exe per call vs persistent channel
```

Requirements for `ssh-session`: `bash` and `base64` on the remote host, key-based
(non-interactive) auth. On Windows the built-in OpenSSH client (`ssh.exe`) is
enough — WSL is not needed.

## License

MIT — see [LICENSE](LICENSE). Based on `@ogulcancelik/pi-ssh-tools` by Can Celik.
