# telegram-harness-cli

`thc` connects a Telegram private chat to a long-lived console coding agent.
The bridge supports Codex, [Antigravity over ACP or tmux](docs/agy.md),
[Claude Code](docs/claudecode.md), and [Freehand](docs/freehand.md). It owns the queue, delivered history, and
recovery state.

## Getting started

First install on Linux x64 or arm64. Use Bash, curl, tar, sha256sum and
flock, and run as the user who will run the agent. The background service
requires a working systemd user session. For foreground use, pass
`--no-start` after `thc-install` and see the [CLI guide](docs/cli.md#foreground-use-and-preparation-only).

Open Bash or Zsh **inside the project where the agent should work** and paste:

```bash
thc_install=$(curl -fsSL https://raw.githubusercontent.com/mikhailsal/telegram-harness-cli/main/install.sh) &&
  bash -c "$thc_install" thc-install &&
  case ":$PATH:" in
    *":$HOME/.local/bin:"*) ;;
    *) export PATH="${PATH:+$PATH:}$HOME/.local/bin" ;;
  esac
```

Once installed, run `thc init` to set up another project or resume an existing
one. Run `thc update` to install the latest packaged release for the current
project. For another harness, follow the [Antigravity quickstart](docs/agy.md#first-install),
[Claude Code quickstart](docs/claudecode.md#first-install), or
[Freehand setup](docs/freehand.md#first-install).

The installer checks the release archive, installs missing Node and Codex
dependencies in your user directories, and starts the setup wizard. Existing
Codex installations are reused. If Codex needs authentication, the wizard
starts its normal sign-in flow.

The installer selects the latest packaged release by default. Pass
`--source` after `thc-install` to build the current `main` commit.

1. Create a dedicated bot with [@BotFather](https://t.me/BotFather). Paste its
   token into the hidden prompt. The wizard verifies the bot and stores its
   credential outside the project.
2. Send the bot a private message. It replies with your numeric Telegram user
   ID. Enter that ID in the terminal to authorize yourself.
3. Choose `read-only`, `workspace-write`, or `danger-full-access`.
4. Once the bridge starts, send a new message such as `hello`. Setup reports
   the first reply, or shows diagnostics after 120 seconds.

For setup or delivery problems, run `thc status`, `thc doctor`, or
`thc tail --lines 50` inside the project.

### Codex adapters

Two Codex adapters are available: the shared app-server protocol and a
guarded tmux runner. Both were first measured on Codex CLI 0.166.0 in the
[protocol](docs/spikes/codex-two-clients.md) and
[tmux](docs/spikes/codex-tmux-input.md) experiments. The tested baseline is now
0.169.0, which `/model` needs and the live acceptance passes on.

The tmux runner disables Codex's interactive startup update check for its
owned sessions. Manage Codex versions outside those sessions and use `thc doctor`
to compare the installed version with the tested baseline and to check that it
answers the `model/list` call that `/model` needs.

The default adapter uses the shared Codex protocol and starts its daemon when
needed. A second run keeps the project's configuration and selected version;
a running bridge continues without a restart. A stopped bridge is started.
To apply an edit to `.thc/config.json`, run `thc stop` and then `thc init`.
Explicit updates and preparation without starting a service are described in
the [CLI guide](docs/cli.md#first-start).

### One bot per project

Each project has its own bot, service, conversation, queue, and ignored `.thc/`
state directory. Run `thc init` in another project and
supply a different bot token. Setup rejects a bot already assigned to another
project for this Linux user. Use a dedicated bot: an unrelated program polling
it can consume updates or cause a conflict.

There is no fixed total bot limit in the application. Multiple project services
can run together; capacity depends on the machine and harness/provider limits.
No maximum simultaneous count has been load-tested.

One bot serves one Telegram user: `allowlist` holds a single ID. That user is
trusted to run shell commands as this Linux user. Groups are ignored and other
private users receive only their ID.
See the [CLI guide](docs/cli.md) for noninteractive setup and source development.

## Behavior and recovery

- Incoming updates are committed before polling advances its offset.
- Work is queued by default. Supported steering targets an identified turn.
- A reconnect reconciles the harness before another submission. Tmux never
  automatically retypes an input whose outcome is unknown.
- Final delivery is retried from saved output. A crash after Telegram
  accepts a response can produce a duplicate; history records that risk.
- Chat history contains delivered text and visible user messages. Hidden
  agent markup, tool output and ephemeral status do not enter search.
- Photos, documents, voice messages and albums are downloaded as files;
  queued or active work protects its attachments from retention cleanup.
- Status, commands and decision cards have durable cleanup state.
- Send [`/usage`](docs/cli.md#daily-use) in Telegram to check subscription
  quotas for Codex app-server or Antigravity ACP.

State and downloaded files live in the folder's ignored `.thc/` directory.
Protect that directory and the bot token. A bot can retain unreceived
updates for at most 24 hours; another poller can consume them first.

## Validate changes

```sh
./quality bootstrap --pre-push
./quality doctor
./quality check
```

The [quality policy](quality.toml) sets the source/function limits, strict
TypeScript checks and coverage floors. Stage the candidate before running the
local check. Keep Git hooks enabled. They run the common checks, including
secret scanning and scenario manifest validation. GitHub Actions runs the
native profile checks, builds, test suites, and coverage in the
[quality workflow](.github/workflows/quality.yml). See the
[agent instructions](AGENTS.md) for the verification workflow.

The [testing guide](docs/testing.md) and
[release checklist](docs/release-checklist.md) cover the separate live
provider and manual Telegram checks for a release.

All project and imported tooling documentation is listed in the
[documentation index](docs/README.md). Release notes are in the
[changelog](CHANGELOG.md); deferred work is listed in [TODOS](TODOS.md).
