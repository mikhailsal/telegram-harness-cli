# Changelog

All notable changes to `thc` are listed here. Versions follow
[Semantic Versioning](https://semver.org/). Releases up to 0.4.0 are
in [older releases](docs/changelog-archive.md).

## [Unreleased]

### Added

- `thc resume ID` continues in Telegram a Freehand conversation that began in
  the terminal. The [Freehand guide](docs/freehand.md) now describes how to move
  a conversation in both directions.

### Fixed

- Freehand 0.2: a conversation that is open in a terminal, or whose folder was
  deleted, is reported as such again. The bridge said that Freehand has no
  sign-in and asked for `freehand login`, which did not help.
- `/model` with Freehand shows only the models of your service. Freehand 0.2
  adds a public catalog with thousands of models of other services to the file
  the bridge reads, and the bridge offered those too. With an API key or a
  gateway, `/model` now asks Freehand for the list.
- A wrong name after `/model` is answered also when the service has hundreds of
  models. The reply with all their names was too long for Telegram, so none came.

### Security

- Update `ws`, the library for the connection to the Codex daemon, to 8.23.4,
  which fixes four denial-of-service vulnerabilities. `thc` uses it only for
  the local socket of the daemon, so they could not be reached from the network.

## [0.7.2] - 2026-12-29

### Fixed

- Telegram Web A no longer replaces the message field with **START** and hides
  the chat after `/stop`, `/compact` or a message added to a running task. The
  status text now stays in the chat for two to three seconds before it is
  deleted, or longer while the agent is slow to accept a message.
- A temporary message (status text, command confirmation, approval card and so
  on) no longer stays in the chat for good when the network fails, Telegram
  limits the requests or the bridge stops while the message is being deleted.
  The bridge tries again for up to 48 hours, also after a restart.
- A tap on a button of a closed card can no longer block the bot. If the bridge
  handled the tap late, for example after a restart, Telegram refused the answer
  to it, and the bot then ignored every later message, also `/stop`.

## [0.7.1] - 2026-12-29

### Fixed

- `/stop` ends the shell command Codex was running. It used to stop only the
  answer, and the command went on in the background. Commands that earlier
  tasks of the same conversation left running end too. If the bridge cannot
  confirm that they ended, the bot says so.
- In Codex tmux mode the conversation continues after the bridge or the
  computer restarts. The bridge used to reconnect without end. A task that the
  restart cut off is reported as interrupted.
- After you change `codex.adapter`, the bridge starts a new conversation in the
  new mode instead of reconnecting without end. If a task is not finished, the
  bot says what to do.
- `thc init` no longer fails with `E_INTERNAL` when you switch from Antigravity
  tmux or Codex tmux to another agent.
- `thc tail` shows why the connection to the agent was lost.
- The bridge works with Claude Code 2.1.337 and any newer version. It used to
  accept only 2.1.337, so every Claude Code update stopped the bot.

## [0.7.0] - 2026-12-28

### Added

- Freehand works as a coding agent. Install it with `thc init --harness freehand
  --sandbox danger-full-access`. `/compact`, `/model`, and `/effort` work too.
  Setup asks whether Freehand may load the project's `AGENTS.md` and skills
  (`--trust-folder` without a terminal). See [Freehand setup](docs/freehand.md).

### Changed

- **Breaking:** one bot serves one Telegram user. If `allowlist` in
  `.thc/config.json` has several IDs, keep one, then run `thc stop` and
  `thc init`.

### Fixed

- Messages about a lost connection, an interrupted task, or an agent error name
  your agent instead of always saying "Codex".
- `/stop` and `/new` sent right after `/compact` now affect the compaction.
- `thc stop` ends a leftover agent process even if the configuration is damaged.
- The live status of a task comes back after a short network failure. It used to
  disappear until the answer.

## [0.6.2] - 2026-12-23

### Fixed

- In Steer mode, a message sent while Codex runs `/compact` or a review is no
  longer lost with "Codex is not accepting input". It waits and goes to Codex
  as the next task.
- A message that was waiting its turn is no longer lost when the connection to
  Codex drops just before it is sent. It goes out after the reconnect.

## [0.6.1] - 2026-12-23

### Fixed

- When Codex fails a task or a context compaction, the Telegram message now
  shows the error in Codex's own words, for example a used-up limit or an
  overloaded model, instead of only pointing to `thc doctor`.
- In Codex tmux mode, a failed task is reported as failed. It was shown as
  "Done, no text response".

## [0.6.0] - 2026-12-22

### Added

- Use Antigravity's native terminal from Telegram with
  `thc init --harness agy --agy-adapter tmux --sandbox danger-full-access`.
  The bridge reads responses from the local transcript without ACP and does
  not resend ambiguous input after a restart. ACP remains the default.
  See [Antigravity setup](docs/agy.md#use-the-tmux-adapter).

### Fixed

- Codex in tmux mode works with Codex 0.178, which hides details of its process
  that the bridge checked before typing. Before, no task started. The bridge now
  uses the command line and what its own tmux server recorded at the start.
- Codex in tmux mode no longer loads your `~/.tmux.conf`. A plugin such as
  tmux-continuum could copy your saved sessions into the bridge's tmux server.
  `thc attach` therefore shows the default tmux keys and look.
- A damaged `.thc/down-notice.json`, for example after a power loss, no longer
  stops the bridge from starting. The bridge treats the file as empty. It also
  flushes its small state files to disk before replacing them, so a power loss
  should not damage them.
- The warning "Another bot instance is receiving updates" comes only when the
  conflict lasts longer than a minute. Before, a short network loss could
  trigger it, because Telegram still held the bridge's own old connection.
  `thc status` and `bridge.log` still show a conflict at once.
- Codex requests to run an MCP tool now appear in Telegram as an Allow or
  Decline card with the tool's arguments. Before, the bridge ignored them and
  the task waited without a sign until it was stopped.
- Allow on a Codex request for extra permissions now grants them, for the
  current turn only, and the card lists what is requested. Before, Codex could
  not read the bridge's answer and granted nothing.
- A Codex request that the bridge cannot show, or cannot tie to one running
  task, is declined and recorded in `bridge.log`, so it no longer holds the
  task forever.
- Allow or Decline pressed while the bridge has no connection to Codex is kept
  and sent when Codex repeats the request. Before, the answer was lost and the
  task could wait forever.
- A Codex request is declined when nobody has written to the bot yet, or when
  its user is no longer on the allowlist. Before, the first case made the bridge
  reconnect again and again, and the second sent the card to a removed user.
- The live status updates less often as a task runs longer: every 5 seconds
  after the first minute and every 20 seconds after ten minutes. Hours of
  updates every second could make Telegram limit the bot and delay the answer.
  `bridge.log` now records how long Telegram asks the bot to wait.
- Antigravity tmux recognizes an empty editor and verifies pasted input when
  Antigravity omits the mode and model from its footer.

## [0.5.0] - 2026-12-09

### Added

- Run Claude Code in Telegram with `thc init --harness claudecode`. The
  Agent SDK reuses conversations between turns, uses the CLI's subscription
  sign-in, and relays questions in supported permission modes. Full-access
  workers and their commands run in a dedicated systemd user scope.
  See [Claude Code setup](docs/claudecode.md).
- Use `/usage` in Telegram to see subscription quotas and when they reset
  for Codex app-server and Antigravity CLI.

### Fixed

- Send messages through Codex tmux when Codex draws a border around the
  terminal input field in color mode. The bridge waits for the temporary
  queue hint to clear after pasting. `/stop` also works while Codex shows a
  quota notice above the field.
- Setup waits for the first successful answer to finish delivering before it
  reports the bridge as ready.
- `thc doctor` closes its Codex connection immediately after checking model
  support, even if the daemon stops responding after it returns the model list.
- If the bridge cannot save the adapter details, execution record, or
  settings before sending a request to the agent, it can now time out the
  request and resume the queue without a reconnect or restart.
- When Codex rejects a model, changing `/effort` or `/fast` keeps the queue
  held and the original button to switch to Codex's default available.

### Security

- Protect the configured Telegram bot token file from local attachments,
  including queued deliveries and credential rotation.
- Keep the Telegram bot token configured through `token.env` out of new
  Codex and tmux processes and Codex diagnostic commands. Existing processes
  keep their original environment until they exit.
