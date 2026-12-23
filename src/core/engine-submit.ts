import { InputNotSentError, SteerRejectedError } from "../adapters/contract.js";
import type { Turn } from "../store/index.js";
import type { RuntimeContext } from "./context.js";
import type { TurnStatuses } from "./status.js";
import { messageFormat } from "./format.js";
import { desiredSettings, recordExecution } from "./settings-audit.js";
import { sentCursor } from "./harness-settings-notice.js";
import { acceptReaction, trackReaction } from "./interactions.js";
import { consumeTurnInbox, nextQueuedTurn, turnText } from "./queue.js";

function pendingFollowup(ctx: RuntimeContext, active: Turn): Turn | undefined {
  const mode = ctx.store.getCursor("followup-mode") ?? ctx.config.mode;
  const followsActive = (turn: Turn): boolean =>
    ctx.store.getCursor(`followup-of/${turn.id}`) === active.id;
  if (
    ctx.store
      .listTurns(["submitting"])
      .some((turn) => turn.sessionId === ctx.sessionId && followsActive(turn))
  )
    return;
  // A button answer can join the running task in Queue mode too.
  return nextQueuedTurn(
    ctx,
    (queued) =>
      !followsActive(queued) &&
      (mode === "steer" || Boolean(ctx.store.questionReply(queued.id))),
  );
}

// Only the harness's number: its text may quote the conversation.
function errorCode(error: unknown): number | "unconfirmed" {
  return error instanceof Error &&
    "code" in error &&
    typeof error.code === "number"
    ? error.code
    : "unconfirmed";
}

// The connection closed before the input left, so the turn waits in the queue
// for the reconnect instead of expiring as unconfirmed.
function requeueUnsent(
  ctx: RuntimeContext,
  turn: Turn,
  error: unknown,
): boolean {
  if (!(error instanceof InputNotSentError)) return false;
  ctx.log("input_not_sent");
  return ctx.store.requeueUnsentTurn(turn.id, ctx.now().toISOString());
}

export async function steerTurn(
  ctx: RuntimeContext,
  statuses: TurnStatuses,
  active: Turn,
): Promise<void> {
  if (
    !active.externalTurnId ||
    !ctx.adapter.steer ||
    !ctx.adapter.capabilities.has("steer")
  )
    return;
  const turn = pendingFollowup(ctx, active);
  if (!turn) return;
  trackReaction(ctx, turn.id);
  const text = await turnText(ctx, turn);
  ctx.store.setCursor(`followup-of/${turn.id}`, active.id);
  if (
    !ctx.store.transitionTurn(turn.id, "queued", "submitting", {
      sessionId: ctx.sessionId,
      updatedAt: ctx.now().toISOString(),
    })
  )
    return;
  try {
    recordExecution(ctx, turn, "steer");
    const result = await ctx.adapter.steer(
      { correlationId: turn.id, text },
      active.externalTurnId,
    );
    if (result === "pending") return;
    ctx.store.transitionTurn(turn.id, "submitting", "active", {
      externalTurnId: active.externalTurnId,
      updatedAt: ctx.now().toISOString(),
    });
    consumeTurnInbox(ctx, turn.id);
    acceptReaction(ctx, turn.id);
    await statuses.acknowledge();
  } catch (error) {
    if (requeueUnsent(ctx, turn, error)) {
      // The turn never saw it, so it may still join after the reconnect.
      ctx.store.setCursor(`followup-of/${turn.id}`, "");
      return;
    }
    if (error instanceof SteerRejectedError) {
      ctx.store.requeueUnsentTurn(turn.id, ctx.now().toISOString());
      return;
    }
    ctx.log("steer_uncertain", { code: errorCode(error) });
    ctx.store.transitionTurn(turn.id, "submitting", "uncertain", {
      updatedAt: ctx.now().toISOString(),
    });
  }
}

export async function submitTurn(
  ctx: RuntimeContext,
  statuses: TurnStatuses,
  turn: Turn,
): Promise<void> {
  // One snapshot per turn: what is sent is what the audit records.
  const settings = ctx.adapter.capabilities.has("configure")
    ? desiredSettings(ctx)
    : undefined;
  messageFormat(ctx, turn);
  trackReaction(ctx, turn.id);
  const text = await turnText(ctx, turn);
  ctx.store.setCursor(`followup-of/${turn.id}`, "");
  if (
    !ctx.store.transitionTurn(turn.id, "queued", "submitting", {
      sessionId: ctx.sessionId,
      updatedAt: ctx.now().toISOString(),
    })
  )
    return;
  try {
    ctx.persistAdapter();
    // Recorded before the first status frame, which names the settings sent.
    recordExecution(ctx, turn, "submit", settings);
    ctx.store.setCursor(sentCursor, JSON.stringify(settings ?? {}));
    statuses.refresh();
    const result = await ctx.adapter.submit({
      correlationId: turn.id,
      text,
      ...(settings ? { settings } : {}),
    });
    ctx.persistAdapter();
    if (result.turnId)
      ctx.store.transitionTurn(turn.id, "submitting", "active", {
        externalTurnId: result.turnId,
        updatedAt: ctx.now().toISOString(),
      });
    consumeTurnInbox(ctx, turn.id);
    acceptReaction(ctx, turn.id);
  } catch (error) {
    if (requeueUnsent(ctx, turn, error)) return;
    ctx.log("submit_uncertain", { code: "unconfirmed" });
    ctx.store.transitionTurn(turn.id, "submitting", "uncertain", {
      updatedAt: ctx.now().toISOString(),
    });
  }
}
