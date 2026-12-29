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
import type {
  AdapterFailureDiagnostics,
  AdapterQuestion,
  ApprovalAnswer,
} from "../contract.js";
import {
  claudeWorkerMarker,
  currentBoot,
  processErrorDetails,
  recordChild,
  stopClaudeWorker,
  within,
  type ClaudeOwner,
} from "./process.js";
import {
  ClaudeSubscriptionRequiredError,
  ClaudeVersionMismatchError,
} from "./result.js";
import { confirmClaudeScope, scopedClaudeCommand } from "./scope.js";

export { within } from "./process.js";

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
  ready(warm: boolean): Promise<void>;
  send(id: UUID, text: string): void;
  close(): Promise<void>;
  diagnostics(): Omit<AdapterFailureDiagnostics, "stage">;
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
  supportsVersion(version: string): boolean;
  session: { sessionId: string } | { resume: string };
  onSpawn: (owner: ClaudeOwner) => void;
  canUseTool: NonNullable<Options["canUseTool"]>;
}

interface WorkerLaunch {
  owner: PromiseWithResolvers<ClaudeOwner>;
  boot: string;
  record: (owner: ClaudeOwner) => void;
  scoped: boolean;
  knownOwner?: ClaudeOwner;
  child?: ChildProcessWithoutNullStreams;
  stderrBytes: number;
  spawnError?: ReturnType<typeof processErrorDetails>;
}

function spawnWorker(
  options: SpawnOptions,
  launch: WorkerLaunch,
): ChildProcessWithoutNullStreams {
  const { command, args, cwd, env, signal } = options;
  const marker = randomUUID();
  const worker = launch.scoped
    ? scopedClaudeCommand(marker, command, args)
    : { command, args };
  const child = spawn(worker.command, worker.args, {
    cwd,
    env: { ...env, [claudeWorkerMarker]: marker },
    detached: true,
    signal,
    stdio: "pipe",
  });
  launch.child = child;
  // Provider diagnostics can contain credentials and local paths.
  child.stderr.on("data", (chunk: Buffer) => {
    launch.stderrBytes += chunk.length;
  });
  child.stdin.on("error", () => undefined);
  child.once("error", (error) => {
    launch.spawnError = processErrorDetails(error);
    launch.owner.reject(error);
  });
  if (child.pid !== undefined) {
    try {
      const owner = recordChild(
        child.pid,
        launch.boot,
        (identified) => {
          if (identified.scoped || identified.start !== null)
            launch.knownOwner = identified;
          launch.record(identified);
        },
        marker,
        launch.scoped,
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
    scoped: options.policy.permissionMode === "bypassPermissions",
    stderrBytes: 0,
  };
  let close: Promise<void> | undefined;
  const query = sdk.query({
    prompt: input as AsyncIterable<SDKUserMessage>,
    options: {
      ...options.session,
      ...options.policy,
      managedSettings: { allowedProviders: ["anthropic"] },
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
  const initialized = within(
    verifyWorker(query, launch, options),
    setupTimeoutMs,
  );
  return {
    query,
    async ready(warm) {
      await initialized;
      if (!warm) return;
      const { account } = await within(query.reinitialize(), setupTimeoutMs);
      requireSubscription(account);
    },
    send: (id, text) => {
      sendPrompt(input, id, text);
    },
    diagnostics: () => workerDiagnostics(launch),
    close: () =>
      (close ??= closeWorker(input, query, launch).catch((error: unknown) => {
        close = undefined;
        throw error;
      })),
  };
}

async function verifyWorker(
  query: Query,
  launch: WorkerLaunch,
  options: Pick<WorkerOptions, "supportsVersion">,
) {
  const [owner, info] = await Promise.all([
    launch.owner.promise,
    query.initializationResult(),
  ]);
  // The CLI may update itself between the version probe and this start.
  const version = info.claude_code_version;
  if (!version || !options.supportsVersion(version))
    throw new ClaudeVersionMismatchError(
      "Claude Code worker version is unsupported",
    );
  if (owner.scoped && owner.marker)
    await confirmClaudeScope(owner.pid, owner.marker);
  requireSubscription(info.account);
}

const subscriptionAccount = z.object({
  apiProvider: z.literal("firstParty"),
  subscriptionType: z
    .string()
    .startsWith("Claude ")
    .refine((tier) => tier !== "Claude API"),
  tokenSource: z.undefined().optional(),
  apiKeySource: z.undefined().optional(),
});

function requireSubscription(account: unknown): void {
  if (!subscriptionAccount.safeParse(account).success)
    throw new ClaudeSubscriptionRequiredError(
      "Claude Code requires a local subscription sign-in",
    );
}

function workerDiagnostics(launch: WorkerLaunch) {
  const exitCode = launch.child?.exitCode;
  const signal = launch.child?.signalCode;
  return {
    ...launch.spawnError,
    ...(exitCode == null ? {} : { exitCode }),
    ...(signal == null ? {} : { signal }),
    stderrBytes: launch.stderrBytes,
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
    if (owner) await stopClaudeWorker(owner);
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
