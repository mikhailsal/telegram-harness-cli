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
// Stands for the questions of a request that asks for a secret. The bridge
// refuses such a request before it shows anything, so this never reaches chat.
const refusedSecret = { id: "", question: "", isSecret: true };
const approvalRequest = z
  .object({
    command: z.string().optional(),
    reason: z.string().optional(),
    itemId: z.string().optional(),
  })
  .loose();

// The fields of a Codex approval or requestUserInput request that the bridge
// shows. A request that asks for a secret is refused as a secret whatever
// its other fields hold, as the core did before it read typed fields.
// Malformed questions leave `questions` out, and the bridge refuses them.
export function requestFields(
  params: unknown,
  question: boolean,
): Pick<AdapterEvent, "questions" | "approvalDetail"> {
  if (question) {
    if (asksSecret(params)) return { questions: [refusedSecret] };
    const parsed = parseQuietly(questionRequest, params);
    return parsed ? { questions: parsed.questions } : {};
  }
  const parsed = approvalRequest.safeParse(params);
  if (!parsed.success) return {};
  const detail =
    parsed.data.command ?? parsed.data.reason ?? parsed.data.itemId;
  return detail === undefined ? {} : { approvalDetail: detail };
}

// Zod can throw a RangeError on a huge malformed request; such a request is
// malformed like any other, not a reason to stop the message handler.
function parseQuietly<T>(schema: z.ZodType<T>, params: unknown): T | undefined {
  try {
    const parsed = schema.safeParse(params);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
function asksSecret(params: unknown): boolean {
  const raw = parseQuietly(rawQuestions, params);
  return (
    raw?.questions.some((item) => secretQuestion.safeParse(item).success) ??
    false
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
