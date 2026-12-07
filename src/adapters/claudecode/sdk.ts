import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID, type UUID } from "node:crypto";
import { Readable } from "node:stream";
import type {
  Options,
  PermissionResult,
  Query,
  SDKUserMessage,
  SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { AdapterQuestion, ApprovalAnswer } from "../contract.js";
import {
  ClaudeProcessCleanupError,
  claudeWorkerMarker,
  currentBoot,
  recordChild,
  stopClaudeGroup,
  within,
  type ClaudeOwner,
} from "./process.js";

export {
  claudeGroupExited,
  ClaudeProcessCleanupError,
  stopClaudeGroup,
  within,
  type ClaudeOwner,
} from "./process.js";

export type ClaudePolicy = Pick<
  Options,
  | "tools"
  | "permissionMode"
  | "allowDangerouslySkipPermissions"
  | "settings"
  | "settingSources"
  | "strictMcpConfig"
  | "disallowedTools"
  | "extraArgs"
>;

export interface ClaudeWorker {
  query: Query;
  ready: Promise<void>;
  send(id: UUID, text: string): void;
  close(): Promise<void>;
}

type ClaudeFailure =
  | "authenticationRequired"
  | "sessionNotFound"
  | "versionMismatch"
  | "processCleanupFailed"
  | "invalidResult"
  | "processFailed";
export type ClaudeResult = { text: string } | { errorCode: ClaudeFailure };

export class ClaudeVersionMismatchError extends Error {}

export function claudeWorkerFailure(
  error: unknown,
  fallback: ClaudeResult,
): ClaudeResult;
export function claudeWorkerFailure(error: unknown): ClaudeResult | undefined;
export function claudeWorkerFailure(
  error: unknown,
  fallback?: ClaudeResult,
): ClaudeResult | undefined {
  if (error instanceof ClaudeVersionMismatchError)
    return { errorCode: "versionMismatch" };
  if (error instanceof ClaudeProcessCleanupError)
    return { errorCode: "processCleanupFailed" };
  return fallback;
}

export const setupTimeoutMs = 10_000;
const shutdownTimeoutMs = 1_000;
type Sdk = typeof import("@anthropic-ai/claude-agent-sdk");
export async function loadClaudeSdk(): Promise<Sdk> {
  const sdk = await import("@anthropic-ai/claude-agent-sdk");
  const { query, getSessionInfo } = sdk;
  if (typeof query !== "function" || typeof getSessionInfo !== "function")
    throw new Error("Claude Agent SDK is incomplete");
  return sdk;
}

interface WorkerOptions {
  executable: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  policy: ClaudePolicy;
  version: string;
  session: { sessionId: string } | { resume: string };
  onSpawn: (owner: ClaudeOwner) => void;
  canUseTool: NonNullable<Options["canUseTool"]>;
}

interface WorkerLaunch {
  owner: PromiseWithResolvers<ClaudeOwner>;
  boot: string;
  record: (owner: ClaudeOwner) => void;
  knownOwner?: ClaudeOwner;
  child?: ChildProcessWithoutNullStreams;
}

function spawnWorker(
  options: SpawnOptions,
  launch: WorkerLaunch,
): ChildProcessWithoutNullStreams {
  const { command, args, cwd, env, signal } = options;
  const marker = randomUUID();
  const child = spawn(command, args, {
    cwd,
    env: { ...env, [claudeWorkerMarker]: marker },
    detached: true,
    signal,
    stdio: "pipe",
  });
  launch.child = child;
  // Provider diagnostics can contain credentials and local paths.
  child.stderr.resume();
  child.stdin.on("error", () => undefined);
  child.once("error", launch.owner.reject);
  if (child.pid !== undefined) {
    try {
      const owner = recordChild(
        child.pid,
        launch.boot,
        (identified) => {
          if (identified.start !== null) launch.knownOwner = identified;
          launch.record(identified);
        },
        marker,
      );
      launch.owner.resolve(owner);
    } catch (error) {
      launch.owner.reject(error);
    }
  }
  return child;
}

function sendPrompt(input: Readable, id: UUID, text: string): void {
  input.push({
    type: "user",
    uuid: id,
    message: { role: "user", content: text },
    parent_tool_use_id: null,
  } satisfies SDKUserMessage);
}

export function startClaudeWorker(
  sdk: Sdk,
  options: WorkerOptions,
): ClaudeWorker {
  const input = new Readable({
    objectMode: true,
    read() {
      // The adapter pushes each prompt when it submits the turn.
    },
  });
  const launch: WorkerLaunch = {
    owner: Promise.withResolvers<ClaudeOwner>(),
    boot: currentBoot(),
    record: options.onSpawn,
  };
  let close: Promise<void> | undefined;
  const query = sdk.query({
    prompt: input as AsyncIterable<SDKUserMessage>,
    options: {
      ...options.session,
      ...options.policy,
      cwd: options.cwd,
      // An explicit environment replaces inheritance. Keep the SDK's own
      // additions when the subprocess starts.
      env: { ...options.env, CLAUDE_CODE_STARTUP_FAILURE_RESULTS: "1" },
      systemPrompt: { type: "preset", preset: "claude_code" },
      pathToClaudeCodeExecutable: options.executable,
      canUseTool: options.canUseTool,
      spawnClaudeCodeProcess: (options) => spawnWorker(options, launch),
    },
  });
  const ready = within(
    Promise.all([launch.owner.promise, query.initializationResult()]),
    setupTimeoutMs,
  ).then(([, info]) => {
    if (info.claude_code_version !== options.version)
      throw new ClaudeVersionMismatchError(
        "Claude Code worker version is unsupported",
      );
  });
  return {
    query,
    ready,
    send: (id, text) => {
      sendPrompt(input, id, text);
    },
    close: () =>
      (close ??= closeWorker(input, query, launch).catch((error: unknown) => {
        close = undefined;
        throw error;
      })),
  };
}

async function closeWorker(
  input: Readable,
  query: Query,
  launch: WorkerLaunch,
): Promise<void> {
  const owner = await within(launch.owner.promise, shutdownTimeoutMs).catch(
    () => launch.knownOwner,
  );
  try {
    if (owner) await stopClaudeGroup(owner);
  } finally {
    input.push(null);
    query.close();
  }
  // Before an owner is recorded, the child has never received a prompt.
  if (!owner && launch.child) await waitForChildExit(launch.child);
}

async function waitForChildExit(
  child: ChildProcessWithoutNullStreams,
): Promise<void> {
  if (child.pid === undefined) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited: PromiseWithResolvers<void> = Promise.withResolvers();
  const onExit = () => {
    exited.resolve();
  };
  child.once("exit", onExit);
  try {
    await within(exited.promise, shutdownTimeoutMs);
  } finally {
    child.removeListener("exit", onExit);
  }
}

const resultSchema = z.object({
  session_id: z.string(),
  subtype: z.string(),
  is_error: z.boolean(),
  result: z.string().optional(),
  api_error: z.string().nullish(),
  api_error_status: z.number().nullish(),
  startup_failure_reason: z.string().optional(),
  user_message_uuid: z.string().optional(),
  user_message_uuids: z.array(z.string()).optional(),
  num_turns: z.number().optional(),
  result_index: z.number().int().nonnegative().optional(),
});
export function parseClaudeResult(message: unknown) {
  const parsed = resultSchema.safeParse(message);
  if (!parsed.success) return;
  const frame = parsed.data;
  const ids =
    frame.user_message_uuids ??
    (frame.user_message_uuid ? [frame.user_message_uuid] : []);
  const result = resultValue(frame);
  const startupFailure =
    "errorCode" in result &&
    (result.errorCode === "sessionNotFound" ||
      result.errorCode === "authenticationRequired");
  const orphaned =
    !ids.length && !startupFailure && frame.is_error && frame.num_turns === 0;
  return {
    sessionId: frame.session_id,
    ids,
    sequence: frame.result_index,
    startupFailure,
    orphaned,
    result,
  };
}

export function isDuplicateClaudeResult(
  frame: NonNullable<ReturnType<typeof parseClaudeResult>>,
  sessionId: string,
  turnId: string,
  last: { id: string; sequence: number },
): boolean {
  return (
    frame.sessionId === sessionId &&
    !frame.ids.includes(turnId) &&
    (frame.ids.includes(last.id) ||
      (frame.sequence ?? Infinity) <= last.sequence)
  );
}

function resultValue(frame: z.infer<typeof resultSchema>): ClaudeResult {
  if (frame.is_error || frame.subtype !== "success") {
    if (frame.startup_failure_reason === "resume_target_not_found")
      return { errorCode: "sessionNotFound" };
    if (
      frame.api_error_status === 401 ||
      frame.api_error === "no_credential" ||
      frame.api_error === "authentication_failed" ||
      /^not logged in\b/iu.test(frame.result ?? "")
    )
      return { errorCode: "authenticationRequired" };
    return { errorCode: "processFailed" };
  }
  return frame.result?.trim()
    ? { text: frame.result }
    : { errorCode: "invalidResult" };
}

function nonBlank(maximum: number) {
  return z
    .string()
    .max(maximum)
    .refine((value) => Boolean(value.trim()));
}
const questionOption = z.object({
  label: nonBlank(100),
  description: z.string().max(1000),
});
const questionSchema = z.object({
  questions: z
    .array(
      z.object({
        question: nonBlank(3800),
        options: z.array(questionOption).min(2).max(4),
        multiSelect: z.literal(false),
      }),
    )
    .min(1)
    .max(4),
});

export function parseClaudeQuestions(
  input: unknown,
): AdapterQuestion[] | undefined {
  const parsed = questionSchema.safeParse(input);
  if (!parsed.success) return;
  const questions = parsed.data.questions;
  if (
    new Set(questions.map(({ question }) => question)).size !== questions.length
  )
    return;
  if (
    questions.some(
      ({ options }) =>
        new Set(options.map(({ label }) => label)).size !== options.length,
    )
  )
    return;
  return questions.map(({ question, options }, index) => ({
    id: String(index),
    question,
    options,
    isSecret: false,
  }));
}

export function denyClaudeTool(
  message: string,
  interrupt = false,
): PermissionResult {
  return { behavior: "deny", message, interrupt };
}

export function answerClaudeQuestion(
  input: Record<string, unknown>,
  questions: AdapterQuestion[],
  answer: ApprovalAnswer,
): PermissionResult {
  if (answer.kind === "approval" && !answer.approved)
    return denyClaudeTool("The user declined the question");
  if (answer.kind !== "answers") throw new Error("Claude Code needs answers");
  const pairs = questions.map(({ question, id }) => {
    const value = answer.answers[id]?.answers;
    if (value?.length !== 1 || !value[0]?.trim())
      throw new Error("Claude Code needs one answer per question");
    return [question, value[0]];
  });
  return {
    behavior: "allow",
    updatedInput: { ...input, answers: Object.fromEntries(pairs) },
  };
}
