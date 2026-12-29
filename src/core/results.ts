import { catalog, withAgent } from "../channels/index.js";
import { harnessDefinition } from "../harnesses/registry.js";
import type { Strings } from "../harnesses/telegram.js";
import type { AdapterEvent } from "../adapters/contract.js";
import type { Turn } from "../store/index.js";
import type { RuntimeContext } from "./context.js";
import { continuedTurnId } from "./continuation.js";
import { commandMayRun } from "./interrupt.js";

type Completion = "completed" | "failed" | "interrupted";
export function logTurnFailure(
  ctx: RuntimeContext,
  turn: Turn,
  event: AdapterEvent,
): void {
  if (
    harnessDefinition(ctx.config).telegram.failure &&
    (event.outcome === "failed" || event.errorCode === "processCleanupFailed")
  )
    ctx.log(`${ctx.config.harness}.turn-failed`, {
      turn: turn.id,
      code: event.errorCode,
      ...event.diagnostics,
      sandbox: ctx.config.sandbox,
    });
}

/** What the owner has to know about a turn they stopped; usually nothing. */
export function stopNotice(
  ctx: RuntimeContext,
  turn: Turn,
  event: AdapterEvent | undefined,
): string {
  if (event?.errorCode === "processCleanupFailed")
    return completionText(ctx, turn, event, "failed");
  if (!commandMayRun(ctx, turn.externalTurnId)) return "";
  return catalog[ctx.store.getCursor("language") === "ru" ? "ru" : "en"]
    .commandNotStopped;
}

export function completionStatus(event: AdapterEvent): Completion {
  return event.outcome ?? "completed";
}
function interruptedText(
  ctx: RuntimeContext,
  strings: Strings,
  cursor: string,
): string {
  const { displayName, telegram } = harnessDefinition(ctx.config);
  if (telegram.interrupted) return telegram.interrupted(strings);
  if (cursor.startsWith("lost/")) return strings.interruptedRestart;
  return withAgent(strings.interrupted, displayName);
}
// The agent's error is not Markdown. Text that Markdown could change goes into
// a code block; anything else stays plain, so its links can be tapped.
function literal(text: string): string {
  if (!/[\\`*_<>[\]~|#$\n\r]|==/u.test(text)) return text;
  const runs = [...text.matchAll(/`+/gu)].map(([run]) => run.length);
  const fence = "`".repeat(Math.max(2, ...runs) + 1);
  return `${fence}\n${text}\n${fence}`;
}
export function compactionFailureText(
  ctx: RuntimeContext,
  event: AdapterEvent,
): string {
  const strings =
    catalog[ctx.store.getCursor("language") === "ru" ? "ru" : "en"];
  const { displayName, telegram } = harnessDefinition(ctx.config);
  if (event.failure)
    return `${withAgent(strings.compactFailedWith, displayName)}\n\n${literal(event.failure)}`;
  // Only a known cause has its own advice.
  const { errorCode = "processFailed" } = event;
  if (errorCode === "processFailed") return strings.compactFailed;
  return (
    telegram.failure?.(strings, event, ctx.config) ?? strings.compactFailed
  );
}
function failureText(
  ctx: RuntimeContext,
  strings: Strings,
  event: AdapterEvent,
): string {
  const { displayName, telegram } = harnessDefinition(ctx.config);
  if (event.failure)
    return `${withAgent(strings.failedWith, displayName)}\n\n${literal(event.failure)}`;
  return telegram.failure?.(strings, event, ctx.config) ?? strings.failed;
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
        : failureText(ctx, strings, event);
  return turn.source === "terminal" && !continuedTurnId(ctx.store, turn)
    ? `${ctx.config.non_tg_marker} ${final}`
    : final;
}
