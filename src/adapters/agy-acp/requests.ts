import { z } from "zod";
import type { AdapterQuestion, ApprovalAnswer } from "../contract.ts";

const permission = z.object({
  sessionId: z.string().min(1),
  toolCall: z.object({
    kind: z
      .enum([
        "read",
        "edit",
        "delete",
        "move",
        "search",
        "execute",
        "think",
        "fetch",
        "switch_mode",
        "other",
      ])
      .nullish()
      .transform((kind) => kind ?? "other"),
    name: z.string().min(1).nullish(),
    title: z.string().min(1).nullish(),
    rawInput: z
      .object({
        CommandLine: z.string().min(1).optional(),
        BypassSandbox: z.boolean().optional(),
      })
      .nullish(),
    locations: z
      .array(
        z.object({
          path: z
            .string()
            .min(1)
            .regex(/^(?![a-z][a-z\d+.-]*:)/iu),
        }),
      )
      .nullish()
      .transform((locations) => locations ?? []),
  }),
  options: z.array(z.object({ kind: z.string(), optionId: z.string().min(1) })),
});
const form = z.object({
  sessionId: z.string().min(1),
  mode: z.literal("form"),
  requestedSchema: z.object({
    type: z.literal("object"),
    properties: z.record(z.string(), z.unknown()),
  }),
});
const choice = z.object({ const: z.string().min(1), title: z.string().min(1) });
const textField = z.strictObject({
  type: z.literal("string"),
  title: z.string().min(1),
  description: z.string().optional(),
});
const choiceField = textField.extend({ oneOf: z.array(choice).min(1) });

export interface AcpApprovalRequest {
  kind: "approval";
  sessionId: string;
  tool: z.infer<typeof permission>["toolCall"];
  approvalDetail: string;
  allowOptionId: string;
  denyOptionId: string;
}

interface QuestionField {
  question: AdapterQuestion;
  values: Map<string, string>;
  allowsOther: boolean;
}

export interface AcpQuestionRequest {
  kind: "question";
  sessionId: string;
  questions: AdapterQuestion[];
  fields: QuestionField[];
}

export type AcpRequest = AcpApprovalRequest | AcpQuestionRequest;

function parseApproval(value: unknown): AcpApprovalRequest | undefined {
  const parsed = permission.safeParse(value);
  if (!parsed.success) return;
  const { sessionId, toolCall, options } = parsed.data;
  const allow = options.filter((option) => option.kind === "allow_once");
  const deny = options.filter((option) => option.kind === "reject_once");
  const allowOptionId = allow[0]?.optionId;
  const denyOptionId = deny[0]?.optionId;
  if (
    allow.length !== 1 ||
    deny.length !== 1 ||
    !allowOptionId ||
    !denyOptionId ||
    allowOptionId === denyOptionId
  )
    return;
  return {
    kind: "approval",
    sessionId,
    tool: toolCall,
    approvalDetail: [
      toolCall.rawInput?.CommandLine ??
        toolCall.title ??
        toolCall.name ??
        toolCall.kind,
      ...toolCall.locations.map(({ path }) => path),
    ].join("\n"),
    allowOptionId,
    denyOptionId,
  };
}

function parseField(
  id: string,
  properties: Record<string, unknown>,
): QuestionField | undefined {
  const parsed = choiceField.safeParse(properties[id]);
  if (!parsed.success) return;
  const values = new Map(
    parsed.data.oneOf.map((option) => [
      option.title.replace(/^\(Recommended\)\s*/iu, "").trim(),
      option.const,
    ]),
  );
  if (values.has("") || values.size !== parsed.data.oneOf.length) return;
  const other = properties[`${id}_other`];
  if (other !== undefined && !textField.safeParse(other).success) return;
  return {
    question: {
      id,
      question: parsed.data.title,
      isSecret: false,
      options: [...values.keys()].map((label) => ({ label, description: "" })),
    },
    values,
    allowsOther: other !== undefined,
  };
}

function parseQuestion(value: unknown): AcpQuestionRequest | undefined {
  const parsed = form.safeParse(value);
  if (!parsed.success) return;
  const {
    sessionId,
    requestedSchema: { properties },
  } = parsed.data;
  const fields: QuestionField[] = [];
  for (const id of Object.keys(properties)) {
    if (/^q\d+_other$/u.test(id) && Object.hasOwn(properties, id.slice(0, -6)))
      continue;
    if (!/^q\d+$/u.test(id)) return;
    const field = parseField(id, properties);
    if (!field) return;
    fields.push(field);
  }
  if (!fields.length) return;
  return {
    kind: "question",
    sessionId,
    questions: fields.map(({ question }) => question),
    fields,
  };
}

export function parseAcpRequest(
  method: string,
  params: unknown,
): AcpRequest | undefined {
  if (method === "session/request_permission") return parseApproval(params);
  if (method === "elicitation/create") return parseQuestion(params);
}

export function requestResult(
  request: AcpRequest,
  answer: ApprovalAnswer,
): unknown {
  if (request.kind === "approval") {
    if (answer.kind !== "approval")
      throw new Error("ACP permission needs an approval decision");
    return {
      outcome: {
        outcome: "selected",
        optionId: answer.approved
          ? request.allowOptionId
          : request.denyOptionId,
      },
    };
  }
  if (answer.kind !== "answers") throw new Error("ACP question needs answers");
  const content = Object.fromEntries(
    request.fields.map((field) =>
      formAnswer(field, answer.answers[field.question.id]?.answers),
    ),
  );
  return { action: "accept", content };
}

function formAnswer(
  field: QuestionField,
  answers: string[] | undefined,
): [string, string] {
  const answer = answers?.[0];
  if (answers?.length !== 1 || answer === undefined)
    throw new Error("An ACP form field needs one answer");
  const id = field.question.id;
  const value = field.values.get(answer);
  if (value !== undefined) return [id, value];
  if (field.allowsOther) return [`${id}_other`, answer];
  throw new Error("Unsupported ACP form answer");
}

export function cancelledRequestResult(request: AcpRequest): unknown {
  return request.kind === "approval"
    ? { outcome: { outcome: "cancelled" } }
    : { action: "cancel" };
}
