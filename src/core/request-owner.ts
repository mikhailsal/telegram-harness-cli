import type { AdapterEvent } from "../adapters/contract.js";
import type { RuntimeContext } from "./context.js";

/**
 * Codex cannot always name the turn of a request. The bridge binds such a
 * request only when a single agent turn runs, so the card never reaches
 * another person's chat. Without a clear owner, or without a chat to ask in,
 * it declines the request: Codex waits for an answer without a time limit.
 */
export function withOwner(
  ctx: RuntimeContext,
  event: AdapterEvent,
): AdapterEvent | undefined {
  if (event.turnId) return event;
  if (
    event.kind !== "approval-requested" &&
    event.kind !== "question-requested"
  )
    return event;
  const turnId = soleTurnId(ctx);
  if (
    turnId &&
    ctx.store.getCursor("chat-id") &&
    ctx.store.getCursor("user-id")
  )
    return { ...event, turnId };
  ctx.log("request_without_owner", { code: "declined" });
  // The engine does not wait for Codex to confirm, so /stop keeps working.
  if (event.requestId)
    ctx.adapter
      .approve({
        requestId: event.requestId,
        decision:
          event.kind === "question-requested"
            ? { kind: "answers", answers: {} }
            : { kind: "approval", approved: false },
      })
      .catch(() => {
        ctx.log("approval_answer_uncertain", { code: "unconfirmed" });
      });
  return;
}

function soleTurnId(ctx: RuntimeContext): string | undefined {
  const running = ctx.store
    .listTurns(["submitting", "active", "uncertain"])
    .filter((turn) => turn.entityId === ctx.entityId);
  const ids = new Set<string>();
  for (const turn of running) {
    if (turn.externalTurnId) ids.add(turn.externalTurnId);
    // A message sent into a running turn belongs to that turn. Any other turn
    // without an ID may be the owner, so the request stays unbound.
    else if (!ctx.store.getCursor(`followup-of/${turn.id}`)) return;
  }
  return ids.size === 1 ? [...ids][0] : undefined;
}
