# Changelog

## 0.3.3

- Register the `ssh_*` tools active for the whole pi session: the model can see
  and call them without a prior `/ssh` command.
- Add the `ssh_connect` tool so the model can open `~/.ssh/config` hosts itself;
  password-interactive hosts still point at `/ssh <host>`.
- Drop the per-tool `promptGuidelines` (the tool descriptions and the SSH
  system-prompt section already carry the same guidance).
- Report the active session through a structured `ssh` system-prompt section
  (diffed/patched by pi) instead of replacing the whole prompt per turn.
- Error when no session is open now names `ssh_connect` instead of only `/ssh`.

## 0.3.2

- Native and WSL transports with optional ControlMaster muxing; multi-host
  session management; session-scoped password broker.
