# Claude Code setup

Claude Code connects your private Telegram bot to a local Claude Code CLI
conversation through Claude Agent SDK. Install Claude Code 2.1.337 as the
Linux user who runs the bridge. The Claude Code setup guide shows how to
[install a specific version](https://code.claude.com/docs/en/setup#install-a-specific-version).

Check the installed version and login status. Run `claude auth login` if
Claude Code requires sign-in.

```sh
claude --version
claude auth status
```

The THC release includes Agent SDK 0.3.337 and uses your installed Claude
Code executable. Sign in with a Claude subscription through the installed
CLI as the bridge user. THC checks the worker reports a first-party Claude
subscription at startup and rechecks before sending each turn to an existing
worker. It isolates the worker from API keys, API profiles, and provider
overrides in the bridge environment. Sign-in stays with Claude Code.

## First install

Once a release includes Claude Code support, run the installer from the
project folder with `--harness claudecode`.

```bash
thc_install=$(curl -fsSL https://raw.githubusercontent.com/mikhailsal/telegram-harness-cli/main/install.sh) &&
  bash -c "$thc_install" thc-install --harness claudecode
```

Use `--source` to build the current main branch when it has the feature ahead
of the packaged release. Follow the bot and owner-ID prompts, choose a
permission mode, then send a new message to the bot. Use `~/.local/bin/thc`
if the current shell has yet to load the installer’s PATH setup.

With a configured bot token file (mode `0600`) and your numeric Telegram ID,
prepare the bridge without starting a background service.

```sh
thc init --harness claudecode --token-file /secure/bot-token \
  --user-id 123 --sandbox read-only --no-start
thc doctor
thc start
```

## Switch an existing bot

While the bridge is idle, run `thc init --harness claudecode` in its project
folder. The bot, queue, and delivered Telegram history carry over. The first
Claude prompt opens a separate conversation. To switch back, run
`thc init --harness codex` or `thc init --harness agy`.
To upgrade an older installation, run the Claude-capable installer with
`--harness claudecode --update`. From a Claude-capable CLI, use
`--harness claudecode --to VERSION` to select a compatible installed build.

The executable defaults to `claude`. To select a compatible executable by
absolute path, stop the bridge, edit `claudecode.executable` in
`.thc/config.json`, and run `thc doctor` followed by `thc start`.
In `workspace-write`, both the configured path and its executable must be
outside the editable project, and the executable must have no hard links.
THC resolves the `PATH` directories for Claude subprocesses and keeps only
existing directories outside the project. If none remain, it tries the
system directories `/usr/bin` and `/bin`. Use trusted custom wrappers and
dependencies.
THC disables Claude Code background updates in its own subprocesses.
Point the bridge at a dedicated, pinned executable if you update the
interactive CLI separately. For a shared native installation,
[disable background updates](https://code.claude.com/docs/en/setup#disable-auto-updates)
for that installation too.
Switching away from Claude Code clears the executable override for
compatibility with older THC releases. Reapply it when switching back.

## Permission modes

| THC mode             | Claude Code behavior                                                                                                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `read-only`          | Restricted mode with Read, Glob, and Grep.                                                                                                                                                                   |
| `workspace-write`    | Restricted mode accepts project edits and presents Claude's single-choice questions in Telegram. Bridge state under `.thc/` is protected from edits.                                                         |
| `danger-full-access` | Claude's bypass-permissions mode. Tools can execute commands with the bridge user's privileges. Claude's single-choice questions appear in Telegram. Requires a working systemd user manager with cgroup v2. |

Restricted modes use Claude Code's file-tool restrictions and exclude shell
and MCP tools from the conversation. In these modes, use a token file without
hard links and choose a path that Claude can represent in a permission rule.
Workers in all modes skip Claude Code user, project, and local settings so
those settings cannot change the worker's billing source. Claude Code still
applies its managed settings and uses the CLI's saved subscription sign-in.
See [Claude Code permissions](https://code.claude.com/docs/en/permissions)
and the [SDK settings sources](https://code.claude.com/docs/en/agent-sdk/typescript#settingsource).

## Daily use and recovery

Messages and attachments use the bridge queue. The first turn starts a Claude
Code process. Later turns in that conversation reuse the process. `/status`
shows the harness and current activity. `/stop` interrupts the current turn,
including a turn waiting for your answer. `/new` closes the current process
and reserves a clean conversation while keeping Telegram history.
In `danger-full-access`, `/stop` stops the entire worker scope. The next
message resumes the saved conversation with a fresh worker. `/new` confirms
the new conversation after the previous worker has stopped.
If `/stop` cannot verify that the worker stopped, Telegram shows a cleanup
failure notice with a pointer to the bridge log.

After a restart, the bridge resumes the saved Claude session by ID. An
interrupted turn is reported as such and is not replayed. Inspect affected
files before resubmitting work. If Claude reports that the conversation is
missing, send `/new` before submitting another request.

This adapter supports `/format` and `/help`. Live terminal attach, steering,
explicit compaction, generic tool approvals, and the Telegram model, effort,
fast, and quota controls are unavailable for Claude Code.

Use `thc doctor --json` to check the executable, compatible version, SDK
availability, and CLI login status. `claudeLoginScope: "cli"` identifies
the login status reported by the installed CLI. If Telegram reports a version
mismatch, select the compatible executable reported by
`thc doctor` and retry with a new message. For an authentication failure,
renew the bridge user's subscription sign-in. Use
`thc tail --lines 50` to inspect bridge errors, including reports that the
bridge could not confirm the previous worker's exit.
In a container, use an init process that reaps orphaned processes so Linux
can retire a stopped worker's process group.

For a failed turn, look for `claudecode.turn-failed` in `thc tail --lines 200`.
Use its `turn` ID to find the corresponding `turn.execution` entry. The
failure `stage` shows where the turn stopped, such as worker initialization,
SDK stream, or result processing. A follow-on cleanup failure also records the
preceding stage. Available details include the deadline, process exit code or
signal, and SDK result code or HTTP status. `invalidResultReason` identifies which
validation rejected a result. The log counts bytes observed on
worker stderr and excludes the stderr text, prompts, and credentials from the
failure entry.
