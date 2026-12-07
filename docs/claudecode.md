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
Code executable. A local Claude plan sign-in or an existing Claude Code
provider configuration can supply authentication.
For a systemd user service, make its credentials and Claude configuration
available in that user's service environment. Sign-in stays with Claude Code.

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
Switching away from Claude Code clears the executable override for
compatibility with older THC releases. Reapply it when switching back.

## Permission modes

| THC mode | Claude Code behavior |
| --- | --- |
| `read-only` | Restricted mode with Read, Glob, and Grep. |
| `workspace-write` | Restricted mode accepts project edits and presents Claude's single-choice questions in Telegram. Bridge state under `.thc/` is protected from edits. |
| `danger-full-access` | Claude's bypass-permissions mode with the normal project and user customizations. Tools can execute commands with the bridge user's privileges. Claude's single-choice questions appear in Telegram. |

Restricted modes use Claude Code's file-tool restrictions and exclude shell
and MCP tools from the conversation. Claude Code applies its managed settings.
The CLI still writes its own session data and uses the configured provider
connection. See [Claude Code permissions](https://code.claude.com/docs/en/permissions)
for the tool and settings model.

## Daily use and recovery

Messages and attachments use the bridge queue. The first turn starts a Claude
Code process. Later turns in that conversation reuse the process. `/status`
shows the harness and current activity. `/stop` interrupts the current turn,
including a turn waiting for your answer. `/new` closes the current process
and reserves a clean conversation while keeping Telegram history.

After a restart, the bridge resumes the saved Claude session by ID. An
interrupted turn is reported as such and is not replayed. Inspect affected
files before resubmitting work. If Claude reports that the conversation is
missing, send `/new` before submitting another request.

This adapter supports `/format` and `/help`. Live terminal attach, steering,
explicit compaction, generic tool approvals, and the Telegram model, effort,
fast, and quota controls are unavailable for Claude Code.

Use `thc doctor --json` to check the executable, compatible version, SDK
availability, and login status. The output also reports the configured
permission mode. If Telegram reports an authentication failure, sign in as
the bridge user and send a new message. Use `thc tail --lines 50` to inspect
bridge errors.
