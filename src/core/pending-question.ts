import { z } from "zod";
import type { AdapterEvent, AdapterQuestion } from "../adapters/contract.ts";
import type { PendingRequest, RequestStatus, Store } from "../store/index.ts";
import type { RuntimeContext } from "./context.ts";
import { soleTurnId } from "./request-owner.ts";

const progressSchema = z.record(
  z.string(),
  z.object({ answers: z.array(z.string()).min(1) }),
);
export type Question = AdapterQuestion;
export type Answers = z.infer<typeof progressSchema>;
export function readQuestions(event: AdapterEvent): Question[] {
  const questions = event.questions ?? [];
  if (!questions.length)
    throw new Error("The question request has no questions");
  if (questions.some((question) => question.isSecret))
    throw new Error("Secret questions cannot be relayed safely");
  return questions;
}
export function hasSecretQuestion(event: AdapterEvent): boolean {
  return event.questions?.some((question) => question.isSecret) ?? false;
}
export function readAnswers(store: Store, requestId: string): Answers {
  const raw = store.getCursor(`question/${requestId}`);
  return raw ? progressSchema.parse(JSON.parse(raw) as unknown) : {};
}
export function nextQuestion(
  questions: Question[],
  answers: Answers,
): Question | undefined {
  return questions.find((question) => answers[question.id] === undefined);
}

const payloadSchema = z.strictObject({
  sessionId: z.string(),
  requestId: z.string(),
  chatId: z.string(),
  userId: z.string(),
  language: z.enum(["ru", "en"]),
  externalTurnId: z.string(),
  detail: z.string(),
  summary: z.string(),
  // Older payloads kept every Codex field; parsing drops the ones the bridge
  // never read.
  questions: z.array(
    z.object({
      id: z.string(),
      question: z.string(),
      isSecret: z.boolean(),
      options: z
        .array(z.object({ label: z.string(), description: z.string() }))
        .nullable()
        .optional(),
    }),
  ),
});
export type Payload = z.infer<typeof payloadSchema>;
export function parsePayload(row: PendingRequest): Payload {
  return payloadSchema.parse(JSON.parse(row.payload) as unknown);
}
const NO_DETAIL = "Approval requested";
export function detail(event: AdapterEvent): string {
  return event.approvalDetail ?? NO_DETAIL;
}
// Codex may reuse a request ID, and an older bridge may have saved the same
// request with a shorter card. Only a row that shows the same text stands for
// the request, unless its answer is already on the way to Codex. A repeat
// without a text keeps the card; cardOutdated still checks it before Allow.
function sameRequest(row: PendingRequest, event: AdapterEvent): boolean {
  const data = parsePayload(row);
  return (
    data.externalTurnId === event.turnId &&
    (event.approvalDetail === undefined ||
      row.status === "answering" ||
      data.detail === event.approvalDetail)
  );
}
export function requestsWithId(
  ctx: RuntimeContext,
  event: AdapterEvent,
  statuses: RequestStatus[],
): PendingRequest[] {
  return ctx.store.listRequests(statuses).filter((row) => {
    const data = parsePayload(row);
    return (
      data.sessionId === event.sessionId && data.requestId === event.requestId
    );
  });
}
export function knownRequest(
  ctx: RuntimeContext,
  event: AdapterEvent,
): PendingRequest | undefined {
  const rows = requestsWithId(ctx, event, [
    "pending",
    "answering",
    "answered",
    "resolved_elsewhere",
    "stale",
    "expired",
    "cancelled",
  ]);
  // An open card decides first: an older row must not hide that it differs.
  const open = rows.find((row) => row.status === "pending");
  if (open) return sameRequest(open, event) ? open : undefined;
  return rows.find((row) => sameRequest(row, event));
}
// After a reconnect Codex repeats a request before the engine reads it, so a
// tap on the saved card can come first. The card must match what Allow grants:
// the same text for the same turn.
export function cardOutdated(ctx: RuntimeContext, data: Payload): boolean {
  const current = ctx.adapter.liveRequest?.(data.requestId);
  if (!current) return false;
  return (
    (current.turnId ?? soleTurnId(ctx)) !== data.externalTurnId ||
    (current.detail || NO_DETAIL) !== data.detail
  );
}
export function requireOwnTurn(
  ctx: RuntimeContext,
  turnId: string,
  event: AdapterEvent,
): void {
  const turn = ctx.store.getTurn(turnId);
  if (!turn || !["submitting", "active", "uncertain"].includes(turn.status))
    throw new Error("Approval turn is not active");
  if (turn.externalTurnId && turn.externalTurnId !== event.turnId)
    throw new Error("Approval turn does not match");
}
export function live(row: PendingRequest, ctx: RuntimeContext): boolean {
  const turn = ctx.store.getTurn(row.turnId);
  return (
    turn !== undefined &&
    ["submitting", "active", "uncertain"].includes(turn.status) &&
    (!turn.externalTurnId ||
      turn.externalTurnId === parsePayload(row).externalTurnId)
  );
}

export function mayDecide(
  ctx: RuntimeContext,
  row: PendingRequest,
  event: { userId: string; chatId: string; messageId: number },
  data: Payload,
): boolean {
  return (
    data.userId === event.userId &&
    data.chatId === event.chatId &&
    live(row, ctx) &&
    ctx.store
      .listTransients()
      .some(
        (card) =>
          card.id === `request/${row.id}` && card.messageId === event.messageId,
      )
  );
}
export function selectedQuestion(
  row: PendingRequest,
  data: Payload,
  action: string,
  store: Store,
): string | undefined {
  if (row.kind !== "question") return;
  const match = /^q(\d+)-(\d+)$/u.exec(action);
  if (!match) return;
  const current = nextQuestion(data.questions, readAnswers(store, row.id));
  const selected = data.questions[Number(match[1])];
  if (!current || selected?.id !== current.id) return;
  return selected.options?.[Number(match[2])]?.label;
}

export async function sendQuestionCard(
  ctx: RuntimeContext,
  chatId: string,
  requestId: string,
  index: number,
  question: Question,
  silent: boolean,
): Promise<number> {
  const message = await ctx.channel.bot.api.sendMessage(
    chatId,
    question.question,
    {
      disable_notification: silent,
      reply_markup: {
        inline_keyboard: (question.options ?? []).map((option, optionIndex) => [
          {
            text: option.label,
            callback_data: `p:${requestId}:q${String(index)}-${String(optionIndex)}`,
          },
        ]),
      },
    },
  );
  return message.message_id;
}
