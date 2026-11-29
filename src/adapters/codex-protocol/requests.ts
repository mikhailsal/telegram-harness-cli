import { z } from "zod";
import type { AdapterEvent, ApprovalAnswer } from "../contract.ts";

const questionSchema = z
  .object({
    id: z.string().min(1),
    question: z.string(),
    isSecret: z.boolean().default(false),
    options: z
      .array(z.object({ label: z.string(), description: z.string() }))
      .nullable()
      .optional(),
  })
  .loose();
const questionRequest = z
  .object({ questions: z.array(questionSchema).min(1) })
  .loose();
const rawQuestions = z.object({ questions: z.array(z.unknown()) }).loose();
const secretQuestion = z.object({ isSecret: z.literal(true) }).loose();
// Stands for a secret question in a malformed request. The bridge refuses
// secret questions before it shows anything, so this text never reaches chat.
const refusedSecret = { id: "", question: "", isSecret: true };
const approvalRequest = z
  .object({
    command: z.string().optional(),
    reason: z.string().optional(),
    itemId: z.string().optional(),
  })
  .loose();

// The fields of a Codex approval or requestUserInput request that the bridge
// shows. Malformed questions leave `questions` out, and the bridge refuses
// the request; one that still asks for a secret is refused as a secret.
export function requestFields(
  params: unknown,
  question: boolean,
): Pick<AdapterEvent, "questions" | "approvalDetail"> {
  if (question) {
    const parsed = questionRequest.safeParse(params);
    if (parsed.success) return { questions: parsed.data.questions };
    return asksSecret(params) ? { questions: [refusedSecret] } : {};
  }
  const parsed = approvalRequest.safeParse(params);
  if (!parsed.success) return {};
  const detail =
    parsed.data.command ?? parsed.data.reason ?? parsed.data.itemId;
  return detail === undefined ? {} : { approvalDetail: detail };
}

function asksSecret(params: unknown): boolean {
  const raw = rawQuestions.safeParse(params);
  return (
    raw.success &&
    raw.data.questions.some((item) => secretQuestion.safeParse(item).success)
  );
}

// The result Codex expects for an answered request.
export function requestResult(
  question: boolean,
  answer: ApprovalAnswer,
): Record<string, unknown> {
  if (question) {
    if (answer.kind !== "answers")
      throw new Error("A question needs answers, not an approval");
    return { answers: answer.answers };
  }
  if (answer.kind !== "approval")
    throw new Error("An approval needs a decision, not answers");
  return { decision: answer.approved ? "accept" : "decline" };
}
