# Completed TODOs

Items moved here from [TODOS](../TODOS.md) once they shipped.

## `thc doctor` can wait 30 s for a daemon that stops answering

Doctor drops its diagnostic connection after `model/list` finishes. A daemon
that answers the request and then ignores WebSocket close frames can no longer
keep the command running for another 30 seconds.

**Completed:** unreleased

## Runtime test waits end early when the system clock steps

The shared runtime `waitFor` measures its timeout with `performance.now()`.
Before the fix, a jump in the system clock cut waits short in seven of ten
local gate runs on 2026-11-22.

Other wall-clock deadlines identified during the investigation are in
`tests/fakes/runtime-fixture.ts`, `tests/core/runtime-recovery.test.ts`,
`tests/live/live-runtime.ts`, `tests/e2e/install-pty.test.ts`,
`src/cli/attach.ts`, `src/cli/setup-lock.ts`, `src/adapters/codex-tmux/ui.ts`,
and the acknowledgment loop in `src/adapters/codex-tmux/index.ts`.

**Completed:** unreleased

## Effort and tier changes break recovery after a model rejection

Queued messages wait while Telegram still selects the rejected model. The
original recovery button also works after `/effort` or `/fast` changes.

**Completed:** unreleased

## A store error before submit leaves the turn submitting

Failures to write the adapter descriptor, execution record, or sent-settings
cursor now move the Telegram turn to `uncertain` immediately. The normal
delivery timeout then lets the next queued request run.

**Completed:** unreleased

## Codex children inherit the bot token variable

The bridge omits the configured `token.env` variable when starting the Codex
daemon, tmux, and Codex CLI commands. The Codex search probe explicitly unsets
the variable for the diagnostic command. Already running processes retain
their original environment.

**Completed:** unreleased

## Install the latest release instead of main

First installs and `thc update` use the verified archive on the latest
GitHub release. Until the first archive is published, first installs can
still build `main` when the latest release is `v0.3.0`.
See [Releasing and versioning](releasing.md).

**Completed:** v0.4.0

## Option buttons for a mid-turn Codex question

**What:** a question Codex asks through `request_user_input_async` shows its options as buttons, and a tap answers it.

**Why:** the question arrives as plain text and the owner types the answer, which in Queue mode waits for the turn to end; Codex's own client answers inside the running turn.

**Context:** the item carries `questions: [{title, options}]` (Codex 0.171.0, `AsyncUserInputQuestion`). The VS Code client answers with a `<send_user_message_question_reply>` block naming `questionItemId`.

**Effort:** human M / CC S
**Priority:** P2
**Depends on:** None

**Completed:** v0.3.0 (2026-11-25), in `src/core/async-question.ts` and `src/core/question-answer.ts`.

## Show model and effort in the live status draft

**What:** add the active model/effort to the per-turn status message.

**Why:** confirms at a glance which model is answering.

**Pros:** visible proof a switch took effect. **Cons:** touches `src/core/status.ts`, a hot file.

**Context:** deferred from the model/effort plan (row E6).

**Effort:** human S / CC S
**Priority:** P3
**Depends on:** None (the model/effort commands shipped in 0.1.0)

**Completed:** v0.2.0 (2026-11-21). The first status line of a Telegram turn names the model, effort and fast tier from its `turn-execution/<turn>/submit` record (`src/core/status-settings.ts`), which submitTurn now writes before the first status frame. A turn sent without an override names none.

## Service tier (`/fast`) toggle

**What:** a `/fast` command that sets `serviceTier` on `turn/start`.

**Why:** Codex exposes service tiers per model (`model/list` `serviceTiers`); owners who switch models may also want speed tiers.

**Pros:** reuses the `/model` settings path. **Cons:** another knob; tier ids vary by account.

**Context:** deferred from the model/effort plan (`docs/designs/telegram-model-effort.md`, row E4). Start from `harness-settings/desired`.

**Effort:** human S / CC S
**Priority:** P3
**Depends on:** None (the model/effort commands shipped in 0.1.0)

**Completed:** v0.2.0 (2026-11-21). `/fast` toggles and `/fast on|off` sets the tier (`src/core/harness-settings-tier.ts`). On sends the current model's tier that Codex names Fast, off sends `serviceTier: null`, which a live probe of codex-cli 0.169.0 showed returns the thread to the standard tier even over a `service_tier` in its config. The tier is stored in `harness-settings/desired` and model changes keep it.

## thc doctor: report whether model switching is supported

**What:** `thc doctor` checks that the installed Codex answers `model/list` (codex-cli 0.169.0 or newer) and says so next to the tested-baseline line.

**Why:** an owner who gets `settingsUnsupported` runs `thc doctor`, as the reply tells them to. Doctor only compares the installed Codex version with the tested baseline (`src/cli/admin.ts:137`), so it shows a version mismatch and no word about model switching.

**Pros:** the error's fix line leads to a real answer. **Cons:** one more RPC in doctor; it needs the app-server running.

**Context:** DX review of the model/effort plan (`docs/designs/telegram-model-effort.md`, DX-7). When this item was written the baseline was 0.166.0 and doctor reported "matches" on a Codex without `model/list`; 0.1.1 moved the baseline to 0.169.0, which removed that false "matches".

**Effort:** human S / CC S
**Priority:** P3
**Depends on:** None (the model/effort commands shipped in 0.1.0)

**Completed:** v0.2.0 (2026-11-21). `thc doctor` reports `version.modelList` (`src/cli/doctor-codex.ts`): `supported`, `unsupported` for a Codex without `model/list`, or `unavailable` when the Codex daemon is not running. It never starts the daemon.

## A second `thc stop` kills the bridge mid-shutdown

**What:** a `thc stop` run while the bridge is already shutting down sends it another SIGTERM. The bridge handles SIGTERM with `process.once` (`src/core/runtime.ts`), so the second one ends it at once, without closing the adapter, the engine or the store.

**Why:** found by /qa of #20 (low severity). It reproduces on real systemd. The folder's unit runs a bridge stand-in that exits 3 s after SIGTERM, `thc stop` waits, and a second `thc stop` from another shell logs `SIGTERM #2` 0.5 s later. The second stop sees `ActiveState=deactivating`, so `requestServiceStop` (`src/cli/service-unit.ts`) returns false and `stop()` falls back to `stopDirectory`. The same double signal happened before #20. A single `thc stop` can send it too when `systemctl stop --no-block` times out (5 s) after systemd queued the job, which needs a stalled user bus: `requestServiceStop` then returns false and `stop()` signals as well (found by /ship's adversarial review of #20).

**Pros:** a stop that systemd already runs could be waited for instead of signalled again; keeping the SIGTERM handler for the whole shutdown would also cover other tools. **Cons:** touches the signal path; #20 left `process.once` out of scope.

**Context:** /qa report `.gstack/qa-reports/run-20261120T080352Z/` capture 014. The store is crash-safe, so no data loss was seen; the risk is an unclean shutdown.

**Effort:** human S / CC S
**Priority:** P3
**Depends on:** None

**Completed:** v0.1.3 (2026-11-21). The bridge keeps its SIGTERM handler until shutdown ends (`src/core/runtime.ts`), so a repeated SIGTERM no longer cuts the shutdown short.
