# Use Antigravity from Telegram

## First install

Install [Antigravity CLI](https://antigravity.google/docs/cli) and sign in with
`agy acp --login`. To use `read-only` or `workspace-write`, set
`"toolPermission": "strict"` in `~/.gemini/antigravity-cli/settings.json` before
running the setup wizard.

From the project directory in Bash or Zsh, download and run the installer:

```bash
thc_install=$(curl -fsSL https://raw.githubusercontent.com/mikhailsal/telegram-harness-cli/main/install.sh) &&
  bash -c "$thc_install" thc-install --harness agy &&
  case ":$PATH:" in
    *":$HOME/.local/bin:"*) ;;
    *) export PATH="${PATH:+$PATH:}$HOME/.local/bin" ;;
  esac
```

Have a dedicated Telegram bot ready. Follow the
[setup steps](../README.md#getting-started) to enter its token, authorize your
Telegram user ID, and send the first message. For another project, run
`thc init --harness agy` from its directory.

## Switch an existing project

While the bridge is idle, run `thc init --harness agy`. The bridge starts a new
Antigravity conversation and retains your Telegram history. Model and effort
choices are stored for each agent. To switch back, run `thc init --harness codex`.
You can also set `--sandbox` when switching.

For a version that predates Antigravity support, add `--update` after
`--harness agy` in the installer block above. That installs the current supported
build and switches the configured project.

The `harness` key in `.thc/config.json` defaults to `codex`. Antigravity uses
`"harness": "agy"` and `"agy": { "adapter": "acp", "executable": "agy" }`.
The tested Antigravity CLI version is 1.5.21. Use `thc doctor` to see the
installed version, the ACP handshake result, and the configured tool
permission setting. The bridge uses your default Antigravity conversation
store.

## Use the tmux adapter

Install `tmux` and open `agy` once in the project to sign in, finish onboarding,
trust the project, and clear any first-run prompts. Exit that terminal, then run:

```bash
thc init --harness agy --agy-adapter tmux --sandbox danger-full-access
```

On an existing idle project this starts a new conversation and preserves
Telegram history. Switch back with `thc init --harness agy --agy-adapter acp`;
add `--sandbox` to change the policy while switching. ACP remains the default.

The native terminal receives Telegram input through tmux. The bridge reads
answers from Antigravity's local full JSONL transcript without invoking ACP.
It never resends an ambiguous input after a restart. The adapter was designed
against the [Antigravity 1.5.27 TUI probe](spikes/agy-tmux.md). A changed or
missing transcript is not replaced with a guessed answer from the screen.
If the bridge leaves an unfinished paste, it replaces its own pane without
submitting the draft. If Antigravity rewrites the transcript so the bridge can
no longer verify its history, the active turn is interrupted and the next task
starts in a fresh Antigravity conversation. If the rewrite happens between
turns, the bridge opens that fresh conversation before sending the queued
request. For a harness or adapter switch,
the chosen CLI build must read both the old and new project configurations.

This mode only supports `danger-full-access`. Antigravity's terminal settings
apply; the bridge cannot answer tool prompts. `thc attach` is read-only for
this adapter. Telegram approvals, `/stop`, `/model`, `/effort`, `/usage`,
`/fast`, `/compact` and steering are unavailable in tmux. Use ACP if you need
restricted tool policies, interactive attach, or Telegram approvals.

## ACP sandbox modes

Antigravity can reach the network in all three modes. The bridge reports this
during setup and in Telegram's `/status`.

| Mode                 | Tool policy                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `read-only`          | Starts Antigravity with `--sandbox`. The bridge denies file-change and sandbox-bypass requests.                     |
| `workspace-write`    | The bridge denies file-change requests outside the project or in `.thc/`. Shell commands require Telegram approval. |
| `danger-full-access` | Uses your Antigravity tool permission setting.                                                                      |

Set `"toolPermission": "strict"` in `~/.gemini/antigravity-cli/settings.json`
before choosing `read-only` or `workspace-write`. Strict mode asks before tool
actions, including reads. The bridge applies the selected sandbox rules to
those requests. It checks the settings file during setup and startup. When
Antigravity advertises the ACP `mode` option, the bridge selects `default` for
restricted modes and `auto` for `danger-full-access` as it opens or resumes a
conversation.
See [Antigravity CLI permissions](https://antigravity.google/docs/cli-permissions).

## Work in the terminal with ACP

Once the running bridge opens a conversation, use `thc attach` to wait for the
current turn to finish and open the same conversation in the Antigravity
terminal. `thc attach --now` asks the bridge to interrupt the active turn
first. The bridge holds your Telegram queue while the terminal is open and
resumes it when you exit. In `read-only`, attach starts the terminal with
`--sandbox`.

If the ACP process exits during a turn, the bridge reports the interruption
and resumes the same conversation. It leaves the interrupted message in history
and goes on to the next queued message.

Use `/model` and `/effort` to choose the model and reasoning level for the next
Antigravity turn, including queued messages. `/fast` and `/compact` are
unavailable for ACP.

Send `/usage` in Telegram to see the percentage of subscription quota used by
model group. When Antigravity supplies a reset time, the bridge shows it in the
project's configured time zone. The bridge reads quotas from the signed-in
Antigravity CLI while your conversation continues.
