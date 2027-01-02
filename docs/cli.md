# CLI guide

## First start

From your project directory, follow the quickstart for
[Codex](../README.md#getting-started), [Antigravity](agy.md),
[Claude Code](claudecode.md), or [Freehand](freehand.md). Each downloads and then runs the installer.
The installer checks GitHub archive digests (SHA-256) and reuses verified
extractions. After `thc-install`, `--release VERSION` selects a packaged release and
`--source` builds a fixed `main` commit with locked dependencies.

Setup reuses compatible Node/npm or installs Node 24.22.0. Codex setup reuses
the CLI or installs 0.169.0 in a persistent per-user directory.
Interactive setup starts native Codex login as needed.

Plain `init` prompts for a bot token without echoing it, verifies its identity
with Telegram, and stores it outside the workspace with mode 0600. The bot's
numeric ID is discovered automatically. `init --token-file /secure/bot-token`
uses an existing credential instead. During the user-ID prompt, send a private
message to the bot and enter the numeric ID it returns. This terminal entry
explicitly authorizes the user; the first unknown sender is not automatically
trusted.

Each project needs a different bot. Initialization checks persistent bot
bindings and registered projects for this Linux user before polling for an ID.
A project whose bridge is still running keeps its bot, even if its
configuration file was removed; for a project registered before bot bindings
existed, the bot is read from the identity its bridge stored, and setup refuses
when that cannot be read. Another process or another machine can still use the same token; do not share
it between pollers. The product has no fixed total project/bot count; practical
concurrent capacity has not been load-tested.

Rerunning plain `init` keeps the existing configuration and selected version.
An active service or foreground bridge is left running; a stopped installation
is resumed, and a resumed installation that has not delivered an answer yet
waits for its first answer again. A service that systemd is still stopping
counts as stopped, even while its bridge is shutting down: setup reports the
wait and starts the service again when the stop finishes. When the folder
keeps a version whose database schema differs from the installer's, setup
leaves the database untouched and skips that wait, so the kept version can
still open it.
`thc update` installs the latest release. `thc init --to VERSION` selects a
compatible installed version. While idle, switch with `--harness codex`,
`--harness agy`, `--harness claudecode`, or `--harness freehand`, optionally setting `--sandbox`.
For older installations, see [Antigravity](agy.md#switch-an-existing-project),
[Claude Code](claudecode.md#switch-an-existing-bot), and
[Freehand](freehand.md#switch-an-existing-bot).
Conflicting `--user-id` or `--token-file` values return `E_CONFIG`, as does a
conflicting `--sandbox` when keeping the same harness and adapter. Edit `.thc/config.json`, then run `thc stop` and `thc init`
to reload. `--dir PATH` selects or creates a project folder. Concurrent setups
serialize installation and registration.

Sandbox choices are `read-only`, `workspace-write` and `danger-full-access`.
The choice is required. The default Codex protocol adapter starts its daemon
automatically when needed.

Without a terminal, supply all required values explicitly:

```sh
node /path/to/telegram-harness-cli/dist/cli/main.js init \
  --token-file /secure/bot-token \
  --user-id 123 \
  --sandbox workspace-write
```

By default, `init` enables and starts a systemd user service. During
first-answer setup it waits up to 120 seconds for full delivery of a
successful answer to a new Telegram message in the active session. First
setup checks the user service manager before prompting for the token.
`--require-first-answer` fails on timeout. See
[setup errors](errors.md#e_first_answer_timeout) for the machine-readable result.
The unit pins Node and records the setup PATH, appending `~/.local/bin` if
needed. Configure custom variables such as `CODEX_HOME` or
`THC_TELEGRAM_API_ROOT` in the user service environment before starting it.
`THC_TELEGRAM_API_ROOT` redirects Bot API calls to another server. The token
file must be a regular file with mode 0600.

The managed CLI is installed as `~/.local/bin/thc`. The quickstart makes it
available in the current shell. Interactive installation can also append
the directory to future Bash, Zsh and sh sessions when needed. Set
`THC_NO_PATH_SETUP=1` to leave shell startup files alone. If your shell uses
another startup mechanism, use `~/.local/bin/thc` or configure its PATH.
The executable prepends a private Node when needed for `env node` and appends
installer-provided Codex. Configuration, database and downloads live in the
project's ignored `.thc/`. Setup adds history instructions to `AGENTS.md` and
installs the history skill under `.agents/skills/thc/`.

If `init` warns about linger, `loginctl enable-linger "$USER"` allows the
user service to survive logout. This is a host setting; follow your host's
authorization policy if it requires administrator approval.

### Foreground use and preparation only

`--no-start` installs the CLI and unit without enabling or starting the service.
Antigravity ACP setup checks the handshake. Tmux setup checks native `agy`,
`tmux`, and the sandbox. Claude Code setup checks its version, SDK, and login.

```sh
thc init --no-start
thc start
```

Press Ctrl+C to stop foreground mode. Claude Code in `danger-full-access`
and Freehand still need a systemd user manager with cgroup v2. Run `thc init` in a working
systemd user session to start the background service.

### Choosing tmux

For Codex, set `codex.adapter` to `"tmux"`: see
[Codex in tmux mode](codex-tmux.md).

For Antigravity tmux, use
`thc init --harness agy --agy-adapter tmux --sandbox danger-full-access`.
See [Antigravity setup](agy.md#use-the-tmux-adapter) for preparation and switching.

### Troubleshooting

| Symptom                                   | Check or next action                                                                                                                                                          |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `thc` is not found                        | Add `~/.local/bin` to PATH or use `~/.local/bin/thc`.                                                                                                                         |
| No answer after initialization            | Run `thc status`, `thc doctor`, then `thc tail --lines 50` in the configured project. Send a new private message after setup starts the bridge.                               |
| Codex cannot be found or is not signed in | Check `codex --version` and `codex login status` as the service's Linux user. After moving Node or Codex, rerun initialization with `--update` from the intended environment. |
| Cannot connect to the systemd user bus    | Use a working systemd user session for background setup, or initialize with `--no-start` and use foreground `thc start`.                                                      |
| Telegram reports a polling conflict       | Stop the other program using this bot token; one bridge should poll it. The chat warning comes after a minute; `thc status` shows it at once.                                 |

## Daily use

Inspect the bridge with `thc status`, `thc doctor`, and `thc tail`. `thc stop`
requests shutdown of the bridge that owns the folder lock. It uses systemd
for the folder's service main process, checking the real path and the given
path for older symlinked setups. For other bridge processes, it sends a
signal. Repeated requests allow shutdown to finish. After 15 seconds,
`thc stop` returns `E_ALREADY_RUNNING` if the bridge is still running.
Use `thc stop && thc init` to restart. systemd can wait up to 90 seconds for
the unit's remaining processes; `thc init` reports that wait.

For Claude Code and Freehand, `thc stop` checks the recorded worker after the bridge
exits or when it is already down. It stops any owned worker group
or scope and returns `E_DEPENDENCY` when cleanup cannot be verified.

As a systemd user service the bridge
starts the Codex daemon in its own transient scope, so `thc stop` and bridge
restarts neither stop Codex nor interrupt its running task; to interrupt the
task itself, send `/stop` in Telegram. For Codex it also ends
every shell command this conversation left running.
A daemon started by an older bridge
still belongs to the bridge unit. Once no task is running in any Codex client
that shares `CODEX_HOME`, run `systemctl --user stop <unit>` (find it with
`systemctl --user list-units 'thc-*'`), `codex app-server daemon stop`, then
`thc init`. For Codex and Antigravity ACP, `thc attach` waits for the active
turn; `thc attach --now` requests an interrupt when the turn is known. In
Antigravity tmux, `thc attach` is read-only even during an active turn, and
`--now` is rejected. Claude Code and Freehand lack it. `thc resume ID` continues
a [Freehand terminal conversation](freehand.md#move-between-telegram-and-the-terminal).

With the Codex protocol adapter or Antigravity ACP, send `/usage` in Telegram
to see the percentage used for each subscription quota window. When the
provider supplies a reset time, the bridge shows it in the project's
configured time zone. Codex reads quotas from app-server using its ChatGPT
sign-in. For Codex in tmux mode, use `/status` in the Codex terminal.
See [Antigravity setup](agy.md) for its quota support.

`/mode queue|steer` controls Telegram follow-ups for Codex and Antigravity
ACP. Antigravity tmux, Claude Code, and Freehand queue follow-ups. `/format rich|regular`
selects the next turn's answer format. The mode chooser, confirmations and
Telegram status use the same names: Queue and Steer (send immediately), with
localized explanations. Without an argument, either command opens
a chooser. Direct arguments and button selections produce the same temporary
confirmation; the next request clears it. Answer format does not change the
animated service status. A question Codex asks during a task arrives as one
message per question with its options as buttons. A tap answers inside the
running task, in Queue mode too; after the task, it starts the next one.
`/new` and completed standalone compaction also produce
temporary service confirmations; user command messages remain in history.
Regular answers finish a rich preview and then convert that same message to
ordinary HTML formatting. The bridge checkpoints its ID before conversion;
recovery retries the edit. Cancellation and preview relocation still finalize
and delete a temporary status because action cancellation did not clear rich
previews in the tested Telegram client.

### Switching the Codex model

With the protocol adapter, `/model` and `/effort` switch the model and the
reasoning effort of the next turns. They need codex-cli 0.169.0 or newer.
`thc doctor` reports it under `version.modelList`: `supported` when the Codex
daemon answers `model/list`, `unsupported` for an older Codex, and `unavailable`
when the daemon is not running. Doctor never starts the daemon; it waits at most
5 seconds for the answer.

| Telegram command          | Result                                                                                   |
| ------------------------- | ---------------------------------------------------------------------------------------- |
| `/model`                  | Card of visible models with descriptions; a tap saves the model, then offers its efforts |
| `/model gpt-6.1-sol`      | Applies that model; an effort it does not support resets to its default                  |
| `/model default`          | Pins the model Codex marks as default, with its default effort                           |
| `/model reset`            | Stops sending a model or effort; the thread keeps its current setting                    |
| `/effort`, `/effort high` | Card or direct change for the current model's efforts                                    |
| `/fast`                   | Toggles Codex's fast service tier; `/fast on` and `/fast off` set it                     |

A choice applies from the next turn, queued messages included; a running turn
keeps its settings, and in Steer mode follow-ups join it. Telegram's choice
wins: while one is set, every Telegram turn sends it, even after a `/model` in
the attached TUI. Without one, the bridge sends nothing and TUI changes stay in
force. `/status` shows the running model, the Telegram override and a note when
they differ. If Codex rejects Telegram's selected model, queued messages wait
for a model change or `/model reset`. `/effort` and `/fast` keep the queue held
and the `Switch to <default>` button usable. Resend the failed message after
switching. Model switching requires the protocol adapter.

`/fast on` sends the current model's tier that Codex names Fast with every
Telegram turn (`priority`, "2x speed, increased usage", in codex-cli 0.169.0);
a model that lists no tier refuses it. `/fast off` sends the standard tier,
which also overrides a `service_tier` set in Codex's config. Codex keeps the
tier for the thread's later turns until a turn changes it. `/model` and `/model reset` keep the fast setting. When
a `/model` choice picks a model that does not list that tier, the confirmation
says so, since every turn still asks for it; `/model reset` sends no model, so
it only says the setting stays on. `/status` shows the fast setting with the
override.
The live status of a Telegram turn names the model, effort and fast tier it was
sent with, as in `💭 Thinking 0:12 · gpt-6.1-sol · effort high · fast`; a turn
sent without an override names none.

`thc tail` reads `.thc/bridge.log`. `setting.applied` records applied mode,
format and model (`harness`) changes, and `turn.execution` records the effective
settings, including the `model`, `effort` and `serviceTier` sent (or `none`;
`standard` after `/fast off`), before a
submission or steering attempt. Their durable audit entries are also stored in
`.thc/store.db` under `meta` keys `setting-applied/UPDATE_ID` and
`turn-execution/TURN_ID/submit|steer`, so log rotation does not erase them.
`telegram.api` records API methods, IDs, timing and outcomes for status and
delivery diagnostics without recording message text or credentials. A successful
API response alone does not prove that a Telegram client removed its preview.

Use `thc search "words"`, `thc around "2026-11-07 18:00:00"`, and
`thc day 2026-11-07` to read visible conversation history. `search --any`
accepts any term; `--fts` accepts raw FTS5 syntax. `--role user|agent`,
`--since`, `--max-chars`, and `--after` narrow or continue results. The
commands do not expose internal message IDs in their output. `thc render
--turn TURN_ID` shows stored visible messages without restarting work. Use
`thc render response.md` or pipe Markdown to `thc render` to apply the same
visibility rules as outgoing Telegram messages without a configured folder.

`--since` accepts a date, a displayed timestamp, or relative days/hours such as
`7d` and `12h`. Invalid calendar dates and out-of-range times are rejected.

`thc update` checks GitHub and applies the latest packaged release when it
is newer. Use `--no-start` to select the release without starting the service.
If your installed version predates `thc update`, run the
[quickstart](../README.md#getting-started) in the configured project with
`--update` after `thc-install`.
`thc init --update` explicitly selects the version of the executable being run.
`thc init --to VERSION --no-start` selects an installed version only if it can
read the current database schema. The installer creates a database backup
before changing versions and never automatically restores an older database.
Each folder records its version separately. The managed `~/.local/bin/thc`
shim chooses that folder's version; outside a folder it chooses the newest
installed version.
Release archives include the locked production dependencies. Source builds use
npm to install those dependencies during initialization.

Errors follow the contract in [errors](errors.md). Each command's `--help`
shows two examples.

## Development from source

The package is not published to npm. For development rather than product setup:

```sh
git clone https://github.com/mikhailsal/telegram-harness-cli.git
cd telegram-harness-cli
npm ci
npm run build
```

Use Node.js 24.22.0 or newer with npm. Invoke the built CLI with its absolute
path from a separate workspace. The README installer keeps its source and build
cache outside the agent's project.
