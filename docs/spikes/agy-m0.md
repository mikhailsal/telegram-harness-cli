# agy M0 spike (Antigravity CLI 1.5.20, 2026-11-29)

This spike checks the assumptions behind the agy harness plan (local design
doc `docs/designs/agy-harness.md`, tasks T1-T8) against a real `agy acp` and
the agy TUI. A small ACP client spawned `agy acp`, logged every frame and
answered the agent's requests. The sanitized frames are in
`tests/fixtures/agy-acp/`.

It used 14 model turns on Gemini 3.8 Flash at the low thinking level. Twelve
of them ran in an isolated app-data dir, which was deleted afterwards. Two
ran in the main store. The spike's conversations there (`e4ecf19c`,
`8c64a0c3` and `d3226b6f`, named in the table below) were deleted by id with
`agy conversations clean <id>`. That command removes the conversation but
leaves its `brain/<id>` folder, which holds the transcript, and the ids in
`cache/conversation_metadata.json` and `cache/last_conversations.json`.
Those leftovers are still in the store. A harness that cleans up its
conversations has to remove `brain/<id>` as well.

## Results

| Question | Result | Evidence |
|---|---|---|
| Handshake | ACP v1. Capabilities: `loadSession`, `sessionCapabilities.resume/close/load/list`, image prompts. `_meta.antigravity.tier`, `systemPrompt.append` | `turn-and-denied-write.jsonl`, first frame |
| Turn end | `session/prompt` answers only at turn end, with `stopReason` and `usage` (input, output, cached, thought tokens). Text arrives as `agent_message_chunk` deltas | `turn-and-denied-write.jsonl` |
| Model and effort | `session/new` returns `configOptions`: `model` (11 families), `thought_level` (low, medium, high, xhigh) and `mode` (default, accept-edits, auto, plan). `session/set_config_option {configId, value}` applies at once and echoes `config_option_update` | `turn-and-denied-write.jsonl` |
| Permissions | `session/request_permission` uses a string id. It carries `toolCall` with `name`, `kind` (`edit`, `execute`, `other`), `locations` and a diff, plus options `allow`/`allow_once` and `deny`/`reject_once`. After a deny the agent is told not to work around it, and the turn ends without text | `turn-and-denied-write.jsonl` |
| Steer | A second `session/prompt` during a turn makes the first request return `end_turn` at once, with no text. The running turn goes on and all its output, including the answer to the second message, belongs to the second request | `steer-and-cancel.jsonl` |
| Cancel | `session/cancel` returns `stopReason: cancelled` within about 10 ms and kills the running shell command. A permission request still open is closed by agy itself; the client does not need to answer it | `steer-and-cancel.jsonl`, `kill-resume-load.jsonl` |
| Restart mid-turn | SIGTERM ends agy within 0.7 s with exit code 0 and kills the tool. A new process accepts `session/resume` with no replay, and the turn does not continue: the model no longer knows the tool output | `kill-resume-load.jsonl` |
| Load | `session/load` replays the history as `user_message_chunk`, `agent_message_chunk` and `tool_call`, before its own response | `kill-resume-load.jsonl` |
| Questions | `ask_question` reaches the client as `elicitation/create`, `mode: form`, `requestedSchema.properties.q1.oneOf[{const, title}]` plus a free-text `q1_other`. The answer `{action: accept, content: {q1: "2"}}` resumes the turn. Option titles may carry a `(Recommended)` prefix | `elicitation.jsonl` |
| Auth error `-32000` | Not reproduced: with another `HOME` the login still works, because the credentials live outside `~/.gemini` | — |
| Isolated store | `agy acp --app-data-dir <relative name>` (absolute paths are refused) keeps the login and gives a separate conversation list and a separate `settings.json` under `~/.gemini/<name>` | live run |
| Owner settings leak | In the default store, ACP applies the owner's `settings.json`. With `toolPermission: "always-proceed"` the agent wrote a file and no `request_permission` arrived | live run, deleted conversation `e4ecf19c` |
| TUI store | The TUI rejects `--app-data-dir` (exit 2), and `ANTIGRAVITY_EXECUTABLE_DATA_DIR` has no effect. The TUI always uses the default store. It takes `--settings <file>` (session-only settings), which skips the folder-trust prompt | live run |
| tmux output source | While the TUI is open, a second `agy acp` process can `session/load` the same conversation by id and gets the TUI's answer as structured chunks. The TUI keeps working | live run, deleted conversation `8c64a0c3` |
| tmux binding | A conversation made with ACP `session/new` opens in the TUI with `--conversation <id>`. The TUI keeps its own model, not the one set over ACP | live run, deleted conversation `d3226b6f` |
| TUI screen | The header shows the account email and plan, the status line shows `mode · model · effort`, and there are dismissable announcement banners | live run |

### Sandbox (D7)

| Action | `agy acp --sandbox` (with or without a trusted workspace) | `mode: plan` |
|---|---|---|
| Shell write inside the workspace | blocked ("Read-only file system") | not attempted: the model wrote a plan and asked for approval |
| Shell write outside | blocked | not attempted |
| File tool (`write_file`) outside the workspace | **allowed** (only the permission prompt guards it) | not attempted |
| Network (`curl https://example.com`) | **open** (HTTP 200) | not attempted |

The docs say the CLI sandbox keeps the workspace writable and the network off
by default. On 1.5.20 on this machine the opposite held. The shell failure
text offers `BypassSandbox`, which goes through a permission request. Plan
mode changes behavior but enforces nothing.

## What changes in the plan

1. **Steer** is native, but the first request's early `end_turn` is not a
   turn end. agy-acp keeps the turn open until the newest request answers.
2. **`/effort`** maps to `thought_level`; **`/model`** maps to the `model`
   config option. There is no `model/list` call to probe; the list comes with
   `session/new`.
3. **Questions** map onto the 0.3.0 question buttons: `oneOf` titles become
   buttons, `q1_other` becomes the typed answer.
4. **Restart** behaves as D3 assumed: a notice, `session/resume`, no
   resubmit.
5. **Approvals depend on the store.** In the default store the owner's
   `always-proceed` turns Telegram approvals off. A thc-owned app-data dir
   would avoid that, but the TUI cannot open it, so `thc attach` would stop
   working. Owner decision D13: both modes use the default store and
   `thc attach` stays. When the effective agy settings auto-approve, the
   bridge allows only `danger-full-access` for agy, and `thc init`,
   `thc start` and `thc doctor` say why.
6. **The spike found a structured read through ACP.** A short-lived ACP
   process read the conversation created by `session/new` through
   `session/load`. Loading in the middle of a TUI turn and approvals under
   `--settings` were not checked. This is historical evidence, not the chosen
   design: the [revised tmux plan](agy-tmux.md) reads the native transcript
   without requiring ACP.
7. **Sandbox levels** cannot be mapped one to one. Owner decision D12:
   `read-only` is `--sandbox` plus the bridge denying every edit and every
   `BypassSandbox` request; `workspace-write` denies edits outside the
   project and sends shell commands to approval cards;
   `danger-full-access` is mode `auto`. The network stays open, and
   `thc init` and `/status` say so.
