import type { AdapterEvent } from "../adapters/contract.js";
import type { RuntimeContext } from "./context.js";

/**
 * Codex cannot always name the turn of an MCP approval. The bridge binds such
 * a request only when a single agent turn runs, so the card never reaches
 * another person's chat. Without a clear owner it declines the request:
 * Codex waits for an answer without a time limit.
 */
export async function withOwner(
  ctx: RuntimeContext,
  event: AdapterEvent,
): Promise<AdapterEvent | undefined> {
  if (event.kind !== "approval-requested" || event.turnId) return event;
  const turnId = soleTurnId(ctx);
  if (turnId) return { ...event, turnId };
  ctx.log("approval_without_owner", { code: "declined" });
  if (!event.requestId) return;
  try {
    await ctx.adapter.approve({
      requestId: event.requestId,
      decision: { kind: "approval", approved: false },
    });
  } catch {
    ctx.log("approval_answer_uncertain", { code: "unconfirmed" });
  }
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
