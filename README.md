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
| `native` | 1 via ControlMaster (POSIX only) | ~1 ssh client fork + mux |
| `native` + `multiplex:false` | **1 per call** (upstream behaviour) | handshake every call |

`native` multiplexing is unavailable on Windows: the Windows OpenSSH client cannot
create unix control sockets. On Windows use `ssh-session` or `wsl-session` instead.
The former one-shot `wsl` transport (ControlMaster through a per-call `wsl.exe`
spawn) was removed: `wsl-session` provides the same one-connection model at a
fraction of the per-call cost, and old configs with `"transport": "wsl"` now
resolve to `wsl-session` with a migration warning.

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
    "legacy*":       { "transport": "wsl-session", "wslDistro": "Ubuntu-24.04" },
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
`PI_SSH_CONTROL_PATH`, `PI_SSH_MUX=0|1` (only affects the `native` transport).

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

## Password login

Key-based auth is strongly recommended, but hosts that only offer password
authentication are supported. Passwords are **memory-only**: they are never
written to disk, never placed in command-line arguments, and never exposed to
the ssh environment.

**How it works**

- `/ssh <host>` first tries your keys/agent as usual. When ssh then asks for a
  password, a native-style masked dialog opens (pending-task background,
  `*` echo), the answer is kept in memory for that session, and later
  reconnects reuse it silently.
- Only password-shaped prompts are cached: a key passphrase typed into the
  same dialog is relayed to ssh but never stored as the host's login password.
- If a stored password stops working (auth failure, including background
  reconnects), it is dropped automatically and the next connect prompts again.
- `/ssh status` shows `password: set (memory only)` — the secret itself is
  never displayed.
- `/ssh off [host|all]` and new pi sessions drop stored passwords.
- A stored password that stops working is cleared automatically on the next
  auth failure, so the next connect prompts again.

**Mechanism and security**

The system ssh client is fed credentials through an `SSH_ASKPASS` helper, the
same mechanism VS Code Remote-SSH uses (plus a capability-token check the
extension adds on top):

- The extension runs a local HTTP endpoint on a per-process named pipe
  (Windows) or a `chmod 600` unix socket under the user's private temp dir
  (POSIX). Each request must present a per-session HMAC token; anything else
  is rejected.
- When ssh needs a password it runs the helper, which relays the request over
  that endpoint and prints the answer for ssh. The password exists only in
  process memory and briefly in the pipe — not in argv, not in ssh's
  environment, and not in any file.
- The Windows askpass runner deliberately does not forward the prompt text:
  cmd.exe re-parses command lines with its own quoting rules, so a
  server-controlled prompt could smuggle commands. Prompt display therefore
  falls back to the session remote id on Windows; POSIX forwards the prompt
  safely (`"$@"`) and shows the parsed user@host.
- Armed connections set `NumberOfPasswordPrompts=1`, so one wrong password
  fails fast instead of retrying (and tripping fail2ban) across automatic
  reconnects.
- Prompt text from the server is parsed and re-rendered with a conservative
  charset; server diagnostics reaching TUI notifications are stripped of
  terminal escape sequences. Neither path echoes server-controlled text raw.
- On WSL transports the ssh client runs inside WSL and cannot reach the
  Windows-side endpoint, so the password is forwarded via `WSLENV` to a
  helper inside a fresh `mktemp -d` 0700 directory in the WSL filesystem
  (no fixed, predictable path). The password appears in the `wsl.exe`
  process environment (readable by the same user only) — this is the
  documented trade-off for WSL; the pipe transports above avoid it. Helper
  directories are removed on session shutdown.

Notes and limits:

- Windows needs an OpenSSH client that supports `SSH_ASKPASS_REQUIRE`
  (Win32-OpenSSH ≥ 8.6, shipped with Windows 11; Windows 10's in-box 8.1
  works through the legacy no-tty+`DISPLAY` path). If the client is too old,
  password auth simply never engages and ssh fails with its usual
  `Permission denied`.
- With password auth armed, encrypted SSH keys can also prompt for their
  passphrase through the same dialog. The typed characters are echoed as
  `*`, so the password length is visible while typing — the usual
  terminal-app trade-off.
- First connection to a host auto-trusts its key (`accept-new`). Because a
  man-in-the-middle could steal a typed password (not just your session),
  pipe transports check `known_hosts` before asking for a password and show
  one confirmation dialog for unknown hosts (declining cancels the auth).
  WSL transports have no prompt text and skip this check.
- Headless/RPC pi sessions have no TUI, so password auth stays disarmed
  there; run `/ssh <host>` interactively once instead.

## Multiple sessions

Sessions are keyed by remote host and stay connected while you work on another
host. `/ssh <host>` opens a session once and afterwards only switches the active
one — switching never tears down connections.

- The six `ssh_*` tools (`ssh_connect`, `ssh_read`, `ssh_write`, `ssh_edit`,
  `ssh_bash`, `ssh_switch`) are registered and active for the whole pi session;
  they target the **active** session and fail with a clear hint when no session
  is open.
- The model can connect itself with the `ssh_connect` tool
  (`{ "host": "<host from ~/.ssh/config>" }`) and switch mid-turn with
  `ssh_switch` (`{ "host": "<id>" }`). Password-protected hosts trigger the
  same askpass dialog as `/ssh`; a stored password is offered automatically.
- Changing directories is bookkeeping, not a reconnection:
  `ssh_connect { host, cwd }` (or `/ssh <host>:/dir`) applies the new working
  directory in place; `/ssh reopen` remains the way to re-resolve config.
- While a session is open, each turn carries a small trailing system message
  stating the active session (host + cwd) — appended to the conversation, so
  the provider prompt prefix stays cache-stable. No SSH content is added to
  the system prompt itself.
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

The status bar shows one plain `id:/cwd` entry per session, in the same style
as other pi extensions: the active session is rendered in accent color, idle
ones dimmed — no markers. `/ssh status` has the full connection detail.

## Platforms

| platform        | transports available                        |
| --------------- | ------------------------------------------- |
| Windows         | `ssh-session`, `wsl-session`¹, `native` (no mux) |
| Linux / macOS   | `ssh-session`, `native` (mux via ControlMaster) |

¹ requires `wsl.exe`; requesting them elsewhere falls back to `ssh-session`
with a warning. The plugin itself is pure Node — no platform-specific
dependencies.

## Tests

Requires Node ≥ 22 on the machine running pi.

```bash
npm test                                   # unit/integration tests (channel protocol, transports, sessions, /ssh, askpass)
node scripts/verify-session.mjs <host>     # real host: per-call latency + connection count
node scripts/verify-mux.mjs <host>         # native ControlMaster multiplexing
```

Requirements for `ssh-session`: `bash` and `base64` on the remote host.
Key-based (non-interactive) auth is recommended; password login is available
interactively as described above. On Windows the built-in OpenSSH client
(`ssh.exe`) is enough — WSL is not needed.

## License

MIT — see [LICENSE](LICENSE). Based on `@ogulcancelik/pi-ssh-tools` by Can Celik.
