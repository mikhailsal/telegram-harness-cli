import { catalog } from "../channels/index.js";
import type { AdapterEvent } from "../adapters/contract.js";
import type { Turn } from "../store/index.js";
import type { RuntimeContext } from "./context.js";
import { continuedTurnId } from "./continuation.js";

type Completion = "completed" | "failed" | "interrupted";
export function completionStatus(event: AdapterEvent): Completion {
  return event.outcome ?? "completed";
}
function interruptedText(
  ctx: RuntimeContext,
  strings: (typeof catalog)[keyof typeof catalog],
  cursor: string,
): string {
  if (ctx.config.harness === "agy") return strings.agyInterrupted;
  if (cursor.startsWith("lost/")) return strings.interruptedRestart;
  return strings.interrupted;
}
export function completionText(
  ctx: RuntimeContext,
  turn: Turn,
  event: AdapterEvent,
  status: Completion,
): string {
  const strings =
    catalog[ctx.store.getCursor("language") === "ru" ? "ru" : "en"];
  const text =
    event.text ?? ctx.store.getCursor(`turn-output/${turn.id}`) ?? "";
  const final =
    status === "completed"
      ? text || strings.empty
      : status === "interrupted"
        ? interruptedText(ctx, strings, event.cursor)
        : strings.failed;
  return turn.source === "terminal" && !continuedTurnId(ctx.store, turn)
    ? `${ctx.config.non_tg_marker} ${final}`
    : final;
}
