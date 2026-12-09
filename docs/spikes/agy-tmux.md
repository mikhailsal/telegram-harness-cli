# Antigravity tmux without ACP

Status: implementation plan with an isolated live TUI probe on Antigravity
CLI 1.5.27. This supersedes the tmux design from the
[M0 spike](agy-m0.md#what-changes-in-the-plan). ACP remains the default
Antigravity mode and is unchanged.

## Match the Codex split

| Operation | Codex tmux | Antigravity tmux |
| --- | --- | --- |
| Start and submit | Native Codex in an owned tmux pane | Native `agy` in an owned tmux pane |
| Inspect the screen | Guard the composer and key presses | Guard the composer and key presses; never forward pane text |
| Acknowledge input and read answers | Read the local rollout JSONL | Read the local full transcript JSONL |
| Recover | Reattach to the pane and reconcile the rollout | Reattach to the pane and reconcile the bound transcript |

The tmux mode never launches `agy acp`, including at startup, during history
reads, on reconnect, or in `thc doctor`. It does not create a conversation in
advance over another transport. Reuse the tmux process runner, not the ACP
adapter. Keep the native executable, workspace, pane ID, PID and process start
time guards. Remove the bot token from the environment before starting the tmux
server.

## What the local files show

Antigravity stores a full JSONL transcript under
`~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/logs/transcript_full.jsonl`.
Records carry `step_index`, `type`, `source` and `status`. Explicit input appears
as `USER_INPUT` / `USER_EXPLICIT`; model text appears in `content` on
`PLANNER_RESPONSE` / `MODEL` records. The compact `transcript.jsonl` can mark text
as truncated. Use the full artifact; do not decode SQLite payloads or switch to
screen scraping when the artifact is missing.

`DONE` is a step status, not a turn-end marker. The CLI changelog also reports
that compaction can rewrite the saved transcript. Neither a quiet file nor a
byte offset alone is enough to prove a completed turn or resume after a rewrite.

## Live probe (2026-12-09)

Native Antigravity CLI 1.5.27 in tmux 3.2a, with a disposable `HOME`, project
and tmux server. It used Gemini 4 Neon (High), sampled the screen and transcript
about every 170 ms, and never started ACP. Samples are in the
[sanitized transcript](../../tests/fixtures/agy-tmux/transcript-full.jsonl) and
[pane frames](../../tests/fixtures/agy-tmux/pane-frames.jsonl).

| Scenario | First input record | Progress and final record |
| --- | --- | --- |
| Multiline reply without tools | 0.19 s | Answer visible while busy at 3.57 s; final row and idle sampled together at 3.74 s. |
| Progress text, a six-second tool call, then a reply | 0.19 s | Text and `tool_calls` in a `DONE` planner row at 4.94 s while the command was running. Final row and idle sampled together at 14.71 s. |
| Prompt without a bridge marker | 0.18 s | Same `USER_INPUT` / `USER_EXPLICIT` type; final row and idle sampled together at 8.03 s. |
| Close the pane during a running tool and reopen with `--conversation <id>` | One matching input before and after reopen | The log kept the old prefix and intermediate planner row, then recorded `GENERIC` / `CANCELED`. No final reply was present after reopen. |

Times are relative to Enter. On this build, the footer said `esc to cancel`
while running and `? for shortcuts` on the idle frame. The editor itself was
empty in both states. This supports using the clean idle frame as a guard
with the trailing transcript record; it does not prove that the two updates
are atomic or that every kind of failure leaves a terminal record.

The CLI wraps explicit input in `<USER_REQUEST>` and appends metadata outside
that block. The multiline body in the block matched the pasted input. Match
the body, not the raw `content` or a substring. A prompt without the bridge
marker has the same record type, so type alone does not prove ownership.
The disposable profile required interactive onboarding and workspace trust;
the bridge must not press through those screens on its own.

## Implementation and acceptance

1. **Bind a conversation.** Start a fresh TUI in a dedicated pane and give the
   bridge session its own ID before Antigravity creates a conversation. Persist
   a unique envelope for the first real Telegram prompt before pasting it.
   Find the exact `USER_REQUEST` body in one new full transcript and persist its
   conversation ID. Time and workspace can narrow discovery but cannot prove
   ownership. Refuse zero or multiple matches; never pick the newest file or
   replay an ambiguous submission. After binding, never discover a replacement
   transcript for that bridge session. Verify that the resolved file is inside
   the expected store; read it without following an unexpected symlink.
2. **Acknowledge and deliver.** On a known empty composer, paste once and
   confirm the intended paste before sending `Enter`. Acknowledge only the
   exact saved envelope in the bound transcript; manual inputs never become
   Telegram turns. Read complete records, use stable step identities for
   replay, and detect truncation, compaction or divergent history without
   redelivering prior output. Forward only the answer for the owned input,
   after a verified completion signal. If completion needs a corroborating
   clean idle composer, use it only as a guard, not as the answer source.
3. **Recover and attach.** Validate the saved pane and transcript binding
   before sending any keys. Reconcile a surviving pane without resubmitting;
   after confirmed pane death, recover any provably completed result and
   report the rest as interrupted. Resume the same Antigravity conversation
   with `--conversation <id>` only after proving the old pane is gone.
   `thc attach` opens a read-only client on the owned pane. Writable attach
   is deferred because a terminal user could switch conversations without
   updating the bridge binding.
4. **Expose only verified capabilities.** Keep the config default at `acp`.
   Reject `read-only` and `workspace-write` in tmux unless its TUI can enforce
   the existing contract. Do not offer Telegram approvals, model settings,
   or interruption in tmux without verified handling. Doctor checks the native
   binary, tmux and the selected policy without an ACP handshake. Run the
   [separate tmux acceptance lane](../testing.md#antigravity-tmux-acceptance)
   before a release.

Before exposing the mode, replay the captured fixtures in tests. Cover
malformed or rewritten history, duplicated envelopes, unrelated concurrent
conversations, stale pane identity, and absent bot-token environment. Run the
bridge against the live TUI, restarting the bridge both during and after a
turn, including completed-but-not-yet-delivered output and abrupt pane loss.
If these checks cannot prove ownership and completion, leave the mode disabled
rather than falling back to ACP or delivering guessed output.
