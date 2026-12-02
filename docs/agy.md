# Use Antigravity from Telegram

Install [Antigravity CLI](https://antigravity.google/docs/cli) and sign in with
`agy acp --login`. From the project directory, run `thc init --harness agy`.
The source installer also accepts `--harness agy` and uses the installed `agy`.

If the project already uses Codex, run `thc init --harness agy` while the
bridge is idle. The bridge starts a new conversation in Antigravity and retains
your Telegram history. Model and effort choices are stored for each agent.
Switch back with `thc init --harness codex`. You can also select `--sandbox`
when switching agents.

If the project is pinned to an older `thc` build, download the current
source installer and run `bash install.sh --harness agy --update` from the
project. This updates the pinned bridge version before switching. For an
already downloaded `thc` build with Antigravity support, run that build's
`thc init --harness agy --update`.

The `harness` key in `.thc/config.json` defaults to `codex`. Antigravity uses
`"harness": "agy"` and `"agy": { "adapter": "acp", "executable": "agy" }`.
The tested Antigravity CLI version is 1.5.21. Use `thc doctor` to see the
installed version, the ACP handshake result, and the configured tool
permission setting. The bridge uses your default Antigravity conversation
store.

## Sandbox modes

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

## Work in the terminal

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
