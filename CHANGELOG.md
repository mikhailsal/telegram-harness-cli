# Changelog

All notable changes to `thc` are listed here. Versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Freehand works as a coding agent next to Codex, Antigravity, and Claude Code.
  Install it with `thc init --harness freehand --sandbox danger-full-access`.
  `/compact` runs Freehand's own compaction, and `/model` and `/effort` change
  its settings. Setup asks whether Freehand may load the project's `AGENTS.md`
  and skills (`--trust-folder` without a terminal). `thc doctor` checks the
  version, the sign-in, and this trust. See [Freehand setup](docs/freehand.md).

### Fixed

- Messages about a lost connection, an interrupted task, or an agent error name
  the agent you use instead of always saying "Codex".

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

## [0.4.0] - 2026-12-04

### Added

- Antigravity CLI can run the Telegram bridge over ACP. Choose it with
  `thc init --harness agy`. Telegram shows tool approvals and questions, and
  `thc attach` hands the session to the Antigravity terminal until you exit.
  See [Antigravity setup](docs/agy.md) for the sandbox rules.
- Run `thc --version` to identify the selected CLI and `thc update` to apply a
  newer packaged GitHub release. Setup can report the first reply as JSON and
  require it for automation with `--require-first-answer`.

### Changed

- The quickstart makes `thc` available immediately and configures supported
  shell profiles when needed. First installs use a verified GitHub release
  archive when available, with production dependencies already included.
- Setup checks the systemd user manager before asking for bot credentials.

### Security

- Update the WebSocket library to fix CVE-2026-140009.

## [0.3.0] - 2026-11-28

### Added

- A question Codex asks during a task shows its options as buttons, one
  message per question. A tap answers it inside the running task, in Queue
  mode too, as Codex's own client does; when no task runs, the answer starts
  the next one. The buttons then show the chosen answer, and a second tap or
  a tap after `/new` changes nothing. A typed answer still works.

### Fixed

- An answer that arrives after another message, such as the answers to queued
  messages, quotes the message it answers again. Before, it dropped the quote
  whenever it replaced its live preview, so you could not tell which question
  it answered. An answer to a question you deleted still arrives, without the
  quote; before, Telegram rejected it and the answer was lost.
- The live status no longer shows two reasoning headings glued together with
  `****` when Codex summarizes its thinking in several parts; it shows the
  newest one.

## [0.2.0] - 2026-11-24

### Added

- `/fast` turns Codex's fast service tier on or off for the next turns, the
  queued ones included. `/fast on` uses the tier the current model offers as
  Fast; `/fast off` returns to the standard tier. Model changes keep it, and
  the confirmation says so when the new model does not list that tier.
- The live status of a Telegram turn names the model, effort and fast tier
  it was sent with, so a `/model`, `/effort` or `/fast` change shows when it
  takes effect.
- `thc doctor` says whether the installed Codex answers the `model/list` call
  that `/model` and `/effort` need, under `version.modelList`. Before, it only
  compared the version with the tested baseline, so an owner sent to doctor by
  the "cannot list models" reply learned nothing about model switching.

### Fixed

- A question Codex asks during a task now reaches Telegram at once as its own
  message, and you answer it with your next message. Codex sends such
  questions alongside its other messages (the `request_user_input_async`
  tool), and the bridge kept only the last message of a task, so the question
  never arrived.

## [0.1.3] - 2026-11-21

### Fixed

- `thc stop` run through a symlinked folder path stops the bridge service that
  an older `thc init` set up under that path, also when the project's store
  does not record the folder. It used to signal the bridge directly, so systemd
  still reported the service as running, and the next `thc init` left the bot
  stopped.
- A second `thc stop` sent while the bridge is shutting down no longer ends it
  at once. The bridge now finishes closing Codex and its store first. Pressing
  Ctrl+C twice still ends a bridge started in the foreground at once.

## [0.1.2] - 2026-11-21

### Fixed

- `thc init` and `thc init --update` say when they wait for systemd to stop
  the bridge service. systemd can take up to 90 seconds for that, and setup
  printed nothing meanwhile, so it looked hung.
- `thc init` starts the service again when systemd is still stopping it and
  the bridge has not exited yet. It used to print "Already initialized and
  running" and leave the bridge stopped once the stop finished. A bridge
  started in the foreground with `thc start` is still left alone.
- `thc stop` stops a bridge that runs as the folder's systemd service through
  systemd. It used to signal the process directly, so systemd still reported
  the service as running while the bridge shut down. A `thc init` in that time
  printed "Already initialized and running", and the bot stayed stopped.
- When Codex restarts its daemon in the middle of a task and resumes the work
  while a newer Telegram message is still being sent, the resumed answer
  arrives as a reply to the original message. It used to be dropped, and the
  chat showed "🖥 ✓ Done, no text response" instead.

## [0.1.1] - 2026-11-17

### Fixed

- The tmux runner works with Codex 0.169.0. That version adds a hint line
  under the status line, and the runner took it for typed text, so every
  message failed with "Codex is not accepting input".
- The tmux runner also reads the composer when Codex shows a notice count
  ("1 warning · f2 to view") under the status line, for example near the
  weekly usage limit. Messages failed the same way.

### Changed

- The tested Codex version is now 0.169.0, the version `/model` needs and the
  live acceptance passes on. `thc doctor` compares against it, and the
  installer installs it when Codex is missing. An existing Codex is still not
  upgraded.
- `npm run test:live` pins its reasoning effort to `low` and takes
  `--effort <level>` and `--model <id>`, so release acceptance no longer
  depends on the Codex defaults of the machine it runs on.

## [0.1.0] - 2026-11-16

The first versioned release.

### Added

- A durable bridge between a Telegram private chat and a long-lived Codex
  session. The bridge owns the queue, the delivered history and the recovery
  state, so messages survive restarts.
- Two Codex adapters: the shared app-server protocol (the default) and a
  guarded tmux runner.
- One-command setup. The installer prepares Node, npm and Codex in your user
  directories. The `thc init` wizard then checks the bot token, authorizes
  your Telegram user, asks for the sandbox level and starts a systemd user
  service.
- One bot per project, each with its own service, conversation, queue and
  state directory.
- Telegram controls: `/mode queue|steer` for follow-ups, `/format rich|regular`
  for answers, `/stop`, `/new`, `/status` and button choosers.
- `/model` and `/effort` switch the Codex model and reasoning effort from
  Telegram:
  - A card lists the visible models with their descriptions. A tap saves the
    model, then offers its efforts.
  - `/model <id>`, `/model default` and `/model reset` change the model
    directly.
  - The choice applies to the next turn and to queued messages, and it stays
    until you change it.
- `/status` shows the model that runs now, what Telegram sets for the next
  turns, and why they differ.
- When Codex rejects a model, the bot says so once and offers a one-tap switch
  to Codex's default. Queued messages wait until you choose.
- Live status drafts with the thinking animation, rich final messages,
  approvals, attachments and history search.
- `thc doctor` compares the installed Codex with the tested baseline. Codex
  stays alive across `thc stop`, and daemon recovery is reported as it
  happened.

### Fixed

- Setup shows the user ID and sandbox prompts. It also writes a
  `WorkingDirectory` systemd accepts and keeps the caller's PATH for the
  service.
- History search rejects invalid dates and accepts relative hours.
- The tmux runner recognizes changing Codex activity headings and suppresses
  the interactive startup update prompt.
