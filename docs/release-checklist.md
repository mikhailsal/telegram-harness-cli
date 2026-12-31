# Release checklist

- Run the required repository quality gate and dependency audit.
- Test both Codex adapters against the supported Codex version with a private test bot.
- With the current Claude Code release, test first reply, follow-up after restart,
  `/stop`, `/new`, and an idle switch in both directions with the same private test bot. Test using the bridge's
  user service and an existing Claude plan sign-in. Confirm two turns keep their
  context, and confirm an authentication failure does not count as a first reply.
- Check the Claude restricted modes and answer a single-choice Claude question in
  both `workspace-write` and `danger-full-access`. Stop a turn with a question
  pending and verify the card is removed and the next turn runs.
- Test Freehand first reply, follow-up after restart, `/stop`, `/new`, and
  `/compact` in a conversation longer than about 20,000 tokens. Confirm that the
  next answer still knows the task and that the session's `config.json` has no
  `compaction` key left.
- Run the [Antigravity tmux acceptance lane](testing.md#antigravity-tmux-acceptance).
  With a separate test bot in a Telegram client, send a task through `agy-tmux`,
  restart the bridge, then send a follow-up. Verify exactly one reply per task,
  no replay of an interrupted task, and a read-only `thc attach`. Do not use
  the Codex `/stop` or approval checklist for tmux.
- Verify init, a full Telegram turn, approvals, restart recovery, attachments, and history search.
- Verify `thc doctor`, version selection, and rollback refusal across schema
  versions. Test attach with Codex and Antigravity and confirm that Claude Code
  and Freehand report attach as unavailable.
- Check all `agent-ready-v1` errors and confirm that tokens are absent from logs and traces.
- Record the acceptance-week and manual agent-behavior checks required by the design.
- Switch the test bot off as described below.

## The test bot stays off outside tests

Start the bridge of the test bot only for a check. After the last check, leave
the current release installed in its folder, not an older version or a source
build, then stop the bridge and take it out of autostart. Run this in the test
bot's folder:

```bash
thc update
thc stop
systemctl --user disable "thc-$(printf %s "$(pwd -P)" | sha256sum | cut -c1-24).service"
```

The service name holds the first 24 digits of the folder path's SHA-256.

Keep this order: `thc init`, and `thc update` when it installs a newer release,
start the service and enable it again. A bridge that is stopped but still
enabled comes back after a reboot. To switch the bot on for the next check, run
`thc init` in the same folder.
