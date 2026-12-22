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
const ELICITATION = "mcpServer/elicitation/request";
// An MCP server's request for consent, or Codex asking before an MCP tool
// call: a form without fields, so Allow or Decline answers it completely.
const consentRequest = z
  .object({
    mode: z.literal("form"),
    serverName: z.string(),
    message: z.string(),
    requestedSchema: z
      .object({
        properties: z
          .record(z.string(), z.unknown())
          .refine((fields) => Object.keys(fields).length === 0),
      })
      .loose(),
    // Codex puts the arguments of the tool call here.
    _meta: z
      .object({ tool_params: z.unknown().optional() })
      .loose()
      .nullish()
      .catch(undefined),
  })
  .loose();
const PERMISSIONS = "item/permissions/requestApproval";
// Only these two groups are shown and granted; anything else Codex may add
// later is neither.
const permissionsRequest = z
  .object({
    reason: z.string().nullish(),
    permissions: z.object({
      network: z.object({}).loose().nullish(),
      fileSystem: z.object({}).loose().nullish(),
    }),
  })
  .loose();
const approvalRequest = z
  .object({
    command: z.string().optional(),
    reason: z.string().optional(),
    itemId: z.string().optional(),
  })
  .loose();

export type RequestKind = "approval" | "question" | "consent" | "permissions";

// How the bridge can answer a server request; undefined when it cannot.
export function requestKind(
  method: string,
  params: unknown,
): RequestKind | undefined {
  if (method === PERMISSIONS)
    return writable(permissionsRequest, params) ? "permissions" : undefined;
  if (method.endsWith("/requestApproval")) return "approval";
  if (method === "item/tool/requestUserInput")
    return !tooDeep(params) && requestFields(params, "question").questions
      ? "question"
      : undefined;
  if (method === ELICITATION && writable(consentRequest, params))
    return "consent";
  return undefined;
}

// Cards, grants and questions are written as JSON, which fails on deep nesting.
function writable(schema: z.ZodType, params: unknown): boolean {
  return !tooDeep(params) && parseQuietly(schema, params) !== undefined;
}
const MAX_DEPTH = 100;
function tooDeep(value: unknown, levels = MAX_DEPTH): boolean {
  if (typeof value !== "object" || value === null) return false;
  return (
    levels === 0 || Object.values(value).some((it) => tooDeep(it, levels - 1))
  );
}

// The answer to a request the bridge cannot show. Codex waits for an answer
// without a time limit, so silence would hold the turn forever.
export function refusal(
  method: string,
  id: string | number,
): Record<string, unknown> {
  if (method === ELICITATION) return { id, result: elicitationResult(false) };
  return {
    id,
    error: { code: -32601, message: "Not supported by this client" },
  };
}
function elicitationResult(approved: boolean): Record<string, unknown> {
  return {
    action: approved ? "accept" : "decline",
    content: approved ? {} : null,
    _meta: null,
  };
}

// The fields of a Codex approval or requestUserInput request that the bridge
// shows. A request that asks for a secret is refused as a secret whatever
// its other fields hold, as the core did before it read typed fields.
// Malformed questions leave `questions` out, and requestKind refuses them.
export function requestFields(
  params: unknown,
  kind: RequestKind,
): Pick<AdapterEvent, "questions" | "approvalDetail"> {
  if (kind === "consent") return consentFields(params);
  if (kind === "permissions") return permissionsFields(params);
  if (kind === "question") {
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

function consentFields(params: unknown): Pick<AdapterEvent, "approvalDetail"> {
  const parsed = parseQuietly(consentRequest, params);
  if (!parsed) return {};
  const args = parsed._meta?.tool_params;
  return {
    approvalDetail: [
      parsed.message,
      `MCP: ${parsed.serverName}`,
      ...(args == null ? [] : [JSON.stringify(args, null, 2)]),
    ].join("\n"),
  };
}

// The requested permissions without the empty groups. The card shows this
// object and Allow grants the same one, so the two cannot differ.
function requestedPermissions(params: unknown): Record<string, unknown> {
  const requested = parseQuietly(permissionsRequest, params)?.permissions;
  return {
    ...(requested?.network ? { network: requested.network } : {}),
    ...(requested?.fileSystem ? { fileSystem: requested.fileSystem } : {}),
  };
}
function permissionsFields(
  params: unknown,
): Pick<AdapterEvent, "approvalDetail"> {
  const reason = parseQuietly(permissionsRequest, params)?.reason;
  const permissions = JSON.stringify(requestedPermissions(params), null, 2);
  return { approvalDetail: [reason, permissions].filter(Boolean).join("\n") };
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

// The result Codex expects for an answered request. Permissions are granted for
// the current turn only.
export function requestResult(
  { kind, params }: { kind: RequestKind; params?: unknown },
  answer: ApprovalAnswer,
): Record<string, unknown> {
  if (kind === "question") {
    if (answer.kind !== "answers")
      throw new Error("A question needs answers, not an approval");
    return { answers: answer.answers };
  }
  if (answer.kind !== "approval")
    throw new Error("An approval needs a decision, not answers");
  if (kind === "consent") return elicitationResult(answer.approved);
  if (kind === "permissions")
    return {
      permissions: answer.approved ? requestedPermissions(params) : {},
      scope: "turn",
    };
  return { decision: answer.approved ? "accept" : "decline" };
}
