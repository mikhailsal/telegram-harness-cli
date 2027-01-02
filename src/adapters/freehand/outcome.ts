import type { AdapterEvent } from "../contract.js";
import { processErrorDetails } from "../claudecode/process.js";
import type { FreehandResult } from "./events.js";
import { FreehandCleanupError, type FreehandExit } from "./worker.js";

export type FreehandOutcome = Pick<
  AdapterEvent,
  "outcome" | "text" | "failure" | "errorCode" | "diagnostics"
>;
/** What the events of one run said about how it went. */
export interface FreehandReport {
  session?: boolean;
  result?: FreehandResult;
  compacted?: boolean;
  compactionError?: string;
  unsupported?: boolean;
}

const failureLimit = 2_000;
export const interrupted: FreehandOutcome = { outcome: "interrupted" };

function exitDetails(exit: FreehandExit) {
  return {
    ...(exit.code === null ? {} : { exitCode: exit.code }),
    ...(exit.signal ? { signal: exit.signal } : {}),
    stderrBytes: exit.stderrBytes,
  };
}

function lastLine(text: string): string {
  return text.trim().split("\n").at(-1)?.trim() ?? "";
}

export function succeeded(result: FreehandResult): boolean {
  return result.status === "done" || result.status === "replied";
}

/** The reasons for not starting that have their own advice in the chat. */
const startErrors = new Map<string, FreehandOutcome["errorCode"]>([
  ["credentials", "authenticationRequired"],
  ["session_busy", "sessionBusy"],
  ["session_not_found", "sessionNotFound"],
  ["session_not_unique", "sessionNotFound"],
]);

function resultOutcome(
  result: FreehandResult,
  exit: FreehandExit,
): FreehandOutcome {
  const summary = result.summary ?? "";
  if (succeeded(result)) return { outcome: "completed", text: summary };
  if (result.status === "interrupted") return interrupted;
  const diagnostics = { stage: "result" as const, ...exitDetails(exit) };
  // Exit code 2 is a run that never started. Freehand 0.1 sends a result for
  // it only when nobody is signed in, and without a code.
  const reason = result.error_code ?? "credentials";
  const errorCode = exit.code === 2 ? startErrors.get(reason) : undefined;
  if (errorCode) return { outcome: "failed", errorCode, diagnostics };
  return {
    outcome: "failed",
    errorCode: "other",
    failure: (summary || result.status).slice(0, failureLimit),
    diagnostics,
  };
}

// Without a result event the reason is only in stderr. Freehand 0.1 reports a
// busy or a missing session this way.
function exitOutcome(exit: FreehandExit): FreehandOutcome {
  if (exit.code === 130) return interrupted;
  const reason = lastLine(exit.stderr);
  const failed = {
    outcome: "failed" as const,
    diagnostics: { stage: "stream" as const, ...exitDetails(exit) },
  };
  if (/\bSessionBusy\b/u.test(reason))
    return { ...failed, errorCode: "sessionBusy" };
  if (/^No single session matches /mu.test(exit.stderr))
    return { ...failed, errorCode: "sessionNotFound" };
  return {
    ...failed,
    errorCode: "processFailed",
    ...(reason ? { failure: reason.slice(0, failureLimit) } : {}),
  };
}

export function turnOutcome(
  report: FreehandReport,
  exit: FreehandExit,
): FreehandOutcome {
  // An answer without a readable session could not be continued.
  const lost = report.result && succeeded(report.result) && !report.session;
  if (report.unsupported || lost)
    return {
      outcome: "failed",
      errorCode: "versionMismatch",
      diagnostics: { stage: "initialize" },
    };
  return report.result ? resultOutcome(report.result, exit) : exitOutcome(exit);
}

/** A compaction run ends with a short reply that nobody asked for. */
export function compactionOutcome(
  report: FreehandReport,
  exit: FreehandExit,
): FreehandOutcome {
  // After an error Freehand may have restored the original conversation.
  if (report.compacted && report.result?.status !== "error")
    return { outcome: "completed" };
  const turn = turnOutcome(report, exit);
  if (turn.outcome !== "completed") return turn;
  return {
    outcome: "failed",
    errorCode: "other",
    failure:
      report.compactionError ??
      "Freehand found nothing old enough to compact in this conversation.",
  };
}

export function launchFailure(error: unknown): FreehandOutcome {
  const cleanup = error instanceof FreehandCleanupError;
  return {
    outcome: "failed",
    errorCode: cleanup ? "processCleanupFailed" : "processFailed",
    diagnostics: {
      stage: cleanup ? "cleanup" : "launch",
      ...processErrorDetails(error),
    },
  };
}
