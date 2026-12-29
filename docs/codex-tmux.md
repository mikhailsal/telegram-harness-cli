# Codex in tmux mode

By default the bridge talks to Codex through its app-server protocol. In tmux
mode it runs the native Codex terminal and types into it.

## Turn it on

Initialize with `thc init --no-start`, install tmux, then edit
`.thc/config.json` and change `codex.adapter` from `"protocol"` to `"tmux"`.
Run `thc start` in the foreground or `thc init` for the user service.

## Change the mode later

A conversation cannot move between the modes. Wait until the bot is idle, edit
`codex.adapter`, and run `thc stop && thc init`. The bridge ends the old
conversation and starts a new one. An answer that Codex finished while the
bridge was off is still delivered. If a task is not finished, also one you
started in Codex itself, the bot asks you to set the old value back until it is.

## Restarts

The Codex terminal belongs to the bridge service and ends with it. The next
start opens a new terminal and resumes the same conversation. A task that was
running is reported as interrupted.

## Stop a task

`/stop` presses Escape in the terminal and then types Codex's own `/stop`
command, which ends every shell command this conversation still has running,
including ones from earlier tasks. If the bridge cannot confirm that they ended,
the bot tells you.
