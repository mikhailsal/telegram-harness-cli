# Use Antigravity from Telegram

Install [Antigravity CLI](https://antigravity.google/docs/cli) and sign in with
`agy acp --login`. From the project directory, run `thc init --harness agy`.
The source installer also accepts `--harness agy` and uses the installed `agy`.

If the project already uses Codex, run `thc init --harness agy` while the
bridge is idle. The bridge closes the old session, starts a conversation in
Antigravity, and retains your Telegram history. Model and effort choices are
stored for each agent. Switch back with `thc init --harness codex`.

The `harness` key in `.thc/config.json` defaults to `codex`. Antigravity uses
`"harness": "agy"` and `"agy": { "adapter": "acp", "executable": "agy" }`.
Use `thc doctor` to see the installed version, the ACP handshake result, and
the effective tool permission setting. The bridge uses your default Antigravity
conversation store.

## Sandbox modes

Antigravity can reach the network in all three modes. The bridge reports this
during setup and in Telegram's `/status`.

| Mode                 | Tool policy                                                                                    |
| -------------------- | ---------------------------------------------------------------------------------------------- |
| `read-only`          | Starts Antigravity with `--sandbox`. The bridge denies edit and sandbox bypass requests.       |
| `workspace-write`    | The bridge denies edits outside the project and sends shell commands to Telegram for approval. |
| `danger-full-access` | Starts Antigravity in auto mode. Your Antigravity tool permission setting applies.             |

Set `"toolPermission": "strict"` in your default Antigravity `settings.json`
before choosing `read-only` or `workspace-write`. Strict mode asks before tool
actions, including reads. The bridge applies the selected sandbox rules to
those requests. The bridge checks the setting during setup and startup.
See [Antigravity CLI permissions](https://antigravity.google/docs/cli-permissions).

## Work in the terminal

Run `thc attach` to wait for the current turn to finish and open the conversation
in the Antigravity terminal. `thc attach --now` asks the bridge to interrupt the
active turn first. The bridge holds your Telegram queue while the terminal is
open and resumes it when you exit.

If the ACP process exits during a turn, the bridge reports the interruption
and resumes the same conversation. It leaves the interrupted message in history
and goes on to the next queued message.

Telegram supports `/model` and `/effort` for Antigravity. `/fast` and
`/compact` are unavailable for ACP.
