import { AnswerNotSentError } from "../adapters/contract.ts";
import type { ApprovalAnswer } from "../adapters/contract.ts";
import type { PendingRequest, Store } from "../store/index.ts";
import type { RuntimeContext } from "./context.ts";
import { cardOutdated, parsePayload, readAnswers } from "./pending-question.ts";
import { isAllowed } from "./request-owner.ts";

type Outcome = "answered" | "expired";

// An answer the harness certainly did not get. The bridge sends it when the
// harness repeats the request. Without this mark the answer may have arrived,
// and the bridge never sends it twice.
const unsentKey = (id: string): string => `request-unsent/${id}`;
export function markUnsent(store: Store, id: string, outcome: Outcome): void {
  store.setCursor(unsentKey(id), outcome);
}
export function unsentOutcome(store: Store, id: string): Outcome | undefined {
  const value = store.getCursor(unsentKey(id));
  return value === "answered" || value === "expired" ? value : undefined;
}

export async function retire(
  ctx: RuntimeContext,
  id: string,
  from: "pending" | "answering",
): Promise<void> {
  if (ctx.store.resolveRequest(id, from, "stale", ctx.now().toISOString()))
    await ctx.transient.remove(`request/${id}`);
}

export async function sendAnswer(
  ctx: RuntimeContext,
  row: PendingRequest,
  decision: ApprovalAnswer,
  outcome: Outcome,
): Promise<void> {
  const data = parsePayload(row);
  if (
    decision.kind === "approval" &&
    decision.approved &&
    cardOutdated(ctx, data)
  ) {
    ctx.log("approval_card_outdated", { code: "not_sent" });
    await retire(ctx, row.id, "answering");
    return;
  }
  ctx.store.setCursor(unsentKey(row.id), "");
  try {
    await ctx.adapter.approve({ requestId: data.requestId, decision });
    const now = ctx.now().toISOString();
    if (ctx.store.resolveRequest(row.id, "answering", outcome, now))
      await ctx.transient.remove(`request/${row.id}`);
  } catch (error) {
    if (error instanceof AnswerNotSentError) {
      markUnsent(ctx.store, row.id, outcome);
      ctx.log("approval_answer_unsent", { code: "waiting_for_repeat" });
    } else ctx.log("approval_answer_uncertain", { code: "unconfirmed" });
  }
}

/**
 * Sends a saved answer to the request the harness just repeated. False means
 * the ID now stands for another request, which needs a card of its own.
 */
export async function resendAnswer(
  ctx: RuntimeContext,
  row: PendingRequest,
): Promise<boolean> {
  const outcome = unsentOutcome(ctx.store, row.id);
  if (row.status !== "answering" || !outcome) return true;
  if (cardOutdated(ctx, parsePayload(row))) {
    await retire(ctx, row.id, "answering");
    return false;
  }
  const decision: ApprovalAnswer =
    row.kind === "question"
      ? { kind: "answers", answers: readAnswers(ctx.store, row.id) }
      : { kind: "approval", approved: row.decision === "accept" };
  await sendAnswer(ctx, row, decision, outcome);
  return true;
}

// A row the bridge cannot read must not stop it from starting.
function cardUser(row: PendingRequest): string | undefined {
  try {
    return parsePayload(row).userId;
  } catch {
    return undefined;
  }
}
/** Declines the saved cards of users who are no longer on the allowlist. */
export function declineRemovedUsers(ctx: RuntimeContext): void {
  for (const row of ctx.store.listRequests(["pending"])) {
    const user = cardUser(row);
    if (user === undefined || isAllowed(ctx, user)) continue;
    if (ctx.store.answerRequest(row.id, "decline", ctx.now().toISOString()))
      markUnsent(ctx.store, row.id, "expired");
  }
}
