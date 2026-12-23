import { catalog } from "../channels/index.js";
import type { AdapterEvent } from "../adapters/contract.js";
import type { Turn } from "../store/index.js";
import type { RuntimeContext } from "./context.js";
import { claudeAuthCommand } from "./config.js";
import { continuedTurnId } from "./continuation.js";

type Completion = "completed" | "failed" | "interrupted";
export function logClaudeTurnFailure(
  ctx: RuntimeContext,
  turn: Turn,
  event: AdapterEvent,
): void {
  if (
    ctx.config.harness === "claudecode" &&
    (event.outcome === "failed" || event.errorCode === "processCleanupFailed")
  )
    ctx.log("claudecode.turn-failed", {
      turn: turn.id,
      code: event.errorCode,
      ...event.diagnostics,
      sandbox: ctx.config.sandbox,
    });
}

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
  return event.failure
    ? `${strings.compactFailedWith}\n\n${literal(event.failure)}`
    : strings.compactFailed;
}
function failureText(
  ctx: RuntimeContext,
  strings: (typeof catalog)[keyof typeof catalog],
  event: AdapterEvent,
): string {
  if (event.failure)
    return `${strings.failedWith}\n\n${literal(event.failure)}`;
  if (ctx.config.harness !== "claudecode") return strings.failed;
  if (event.errorCode === "authenticationRequired")
    return strings.claudeAuth.replace("claude auth login", () =>
      claudeAuthCommand(ctx.config, "login"),
    );
  if (event.errorCode === "sessionNotFound") return strings.claudeSessionLost;
  if (event.errorCode === "versionMismatch")
    return strings.claudeVersionMismatch;
  if (event.errorCode === "processCleanupFailed")
    return strings.claudeCleanupFailed;
  return strings.claudeFailed;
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
