import type { AdapterEvent } from "../adapters/contract.js";
import type { Turn } from "../store/index.js";
import type { RuntimeContext } from "./context.js";

// The agent accepts /compact before its first event creates the turn in the
// store. Until then these cursors stand for that turn, so that a /stop or /new
// from the same Telegram batch still finds it.
const deadlineCursor = "compact-expected";
const stopCursor = "compact-expected-stop";

export function forgetExpectedCompaction(ctx: RuntimeContext): void {
  ctx.store.setCursor(deadlineCursor, "");
  ctx.store.setCursor(stopCursor, "");
}
export function expectCompaction(ctx: RuntimeContext): void {
  // A start event that never comes must not hold the queue forever.
  const deadline = ctx.now().getTime() + ctx.config.submit_ack_timeout * 1000;
  ctx.store.setCursor(deadlineCursor, String(deadline));
  ctx.store.setCursor(stopCursor, "");
}
export function compactionExpected(ctx: RuntimeContext): boolean {
  const deadline = Number(ctx.store.getCursor(deadlineCursor) ?? "");
  return ctx.now().getTime() < deadline;
}
export function stopExpectedCompaction(ctx: RuntimeContext): void {
  if (compactionExpected(ctx)) ctx.store.setCursor(stopCursor, "1");
}
/** Hands a waiting /stop over to the turn the compaction has just started. */
export function startExpectedCompaction(
  ctx: RuntimeContext,
  turn: Turn,
  event: AdapterEvent,
): void {
  if (event.kind !== "turn-started" || turn.source !== "terminal") return;
  if (event.rootTurnId !== undefined || !compactionExpected(ctx)) return;
  const stopped = ctx.store.getCursor(stopCursor) === "1";
  forgetExpectedCompaction(ctx);
  if (!stopped) return;
  ctx.store.setCursor(`user-stop/${turn.id}`, "1");
  ctx.store.setCursor("stop-pending", "1");
}
