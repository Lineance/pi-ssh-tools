# Changelog

## 0.3.3

- Register the `ssh_*` tools active for the whole pi session: the model can see
  and call them without a prior `/ssh` command.
- Add the `ssh_connect` tool so the model can open configured SSH hosts itself.
  It verifies the resulting session actually matches the requested host, and
  `cwd` is applied in place on an already-open host (no transport rebuild) —
  changing directories no longer reconnections anything.
- Deliver session state as a small trailing system message via the `context`
  hook instead of a system-prompt section or forced prompt: append-only, so the
  provider prompt prefix stays cache-stable, and turns without an open session
  carry no SSH content at all.
- Drop the per-tool `promptGuidelines`: the tool descriptions already carry the
  same guidance.
- The no-session error now names `ssh_connect` instead of only `/ssh`.

## 0.3.2

- Native and WSL transports with optional ControlMaster muxing; multi-host
  session management; session-scoped password broker.
