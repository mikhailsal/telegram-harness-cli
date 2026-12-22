import type { AdapterEvent } from "../adapters/contract.js";
import type { Turn } from "../store/index.js";
import type { RuntimeContext } from "./context.js";
import { routingTurnId } from "./continuation.js";

/**
 * Codex cannot always name the turn of a request. The bridge binds such a
 * request only when a single agent turn runs, so the card never reaches
 * another person's chat. Without a clear owner it declines the request: Codex
 * waits for an answer without a time limit.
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
  if (turnId) return { ...event, turnId };
  declineRequest(ctx, event);
  return;
}

/** Answers a request that nobody can decide on in Telegram. */
export function declineRequest(ctx: RuntimeContext, event: AdapterEvent): void {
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
}

/** The chat that asked for the turn, or else the last one to write. */
export function approvalTarget(
  ctx: RuntimeContext,
  turn: Turn,
): { chat: string; user: string } | undefined {
  const owner = routingTurnId(ctx.store, turn.id);
  const inbox = ctx.store
    .listInbox(["assigned", "consumed"])
    .find((row) => row.turnId === owner);
  const chat = inbox?.chatId ?? ctx.store.getCursor("chat-id");
  const user = inbox?.userId ?? ctx.store.getCursor("user-id");
  return chat && user && isAllowed(ctx, user) ? { chat, user } : undefined;
}
export function isAllowed(ctx: RuntimeContext, userId: string): boolean {
  return ctx.config.allowlist.includes(Number(userId));
}

export function soleTurnId(ctx: RuntimeContext): string | undefined {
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
