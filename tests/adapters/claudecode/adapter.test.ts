import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type {
  AdapterEvent,
  ApprovalDecision,
  HarnessAdapter,
} from "../../../src/adapters/contract.js";
import { parseConfig, type Config } from "../../../src/core/config.js";
import {
  assertClaudeProcessExited,
  claudeCodeHarness,
} from "../../../src/harnesses/claudecode.js";
import { openStore } from "../../../src/store/index.js";
import { fakeClaudeExecutable, processState } from "../../fakes/claudecode.js";

vi.mock(import("../../../src/adapters/claudecode/scope.js"), () => ({
  scopedClaudeCommand: (_: string, command: string, args: string[]) => ({
    command,
    args,
  }),
  confirmClaudeScope: () => Promise.resolve(),
  claudeScopeExited: () => Promise.resolve(true),
  stopClaudeScope: () => Promise.resolve(),
}));

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

function track(adapter: HarnessAdapter): HarnessAdapter {
  cleanups.push(() => adapter.close());
  return adapter;
}

async function setup(
  sandbox: Config["sandbox"] = "read-only",
  tokenFile = false,
) {
  const root = await mkdtemp(join(tmpdir(), "thc-claude-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "project");
  await mkdir(directory);
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(directory, "claude-config"));
  vi.stubEnv("CLAUDE_CODE_PROJECT_DIR_NAME", undefined);
  const store = openStore(join(directory, "store.db"));
  cleanups.push(() => {
    store.close();
    return Promise.resolve();
  });
  const executable = join(root, "fake-claude");
  await writeFile(executable, fakeClaudeExecutable, { mode: 0o700 });
  const token = tokenFile
    ? { file: join(directory, "bot-token") }
    : { env: "THC_TEST_CLAUDE_TOKEN" };
  if (token.file) await writeFile(token.file, "0:fixture", { mode: 0o600 });
  const config = parseConfig({
    token,
    allowlist: [1],
    sandbox,
    harness: "claudecode",
    claudecode: { executable },
  });
  const ctx = { config, directory, store };
  const adapter = track(await claudeCodeHarness.open(ctx));
  const { id } = await adapter.newSession();
  claudeCodeHarness.persist(adapter, store, id);
  return { ...ctx, adapter, sessionId: id };
}

async function receive(
  iterator: AsyncIterator<AdapterEvent>,
  kind: AdapterEvent["kind"],
) {
  for (;;) {
    const event = await iterator.next();
    if (event.done)
      throw new Error("Adapter stream ended without the requested event");
    if (event.value.kind === kind) return event.value;
  }
}

it("keeps the next turn active when an earlier interrupt receipt fails late", async () => {
  const { adapter } = await setup();
  const events = adapter.observe()[Symbol.asyncIterator]();
  const first = await adapter.submit({
    correlationId: "first",
    text: "late-interrupt",
  });
  await receive(events, "progress");
  const stopped = adapter.interrupt(first.turnId ?? "");
  expect(await receive(events, "turn-completed")).toMatchObject({
    outcome: "interrupted",
  });
  const next = await adapter.submit({ correlationId: "next", text: "hold" });
  await receive(events, "progress");
  await stopped;
  expect(await adapter.pendingState?.()).toBe("some");
  await adapter.interrupt(next.turnId ?? "");
  expect(await receive(events, "turn-completed")).toMatchObject({
    correlationId: "next",
    outcome: "interrupted",
  });
});

async function turn(adapter: HarnessAdapter, text: string) {
  const iterator = adapter.observe()[Symbol.asyncIterator]();
  const { turnId } = await adapter.submit({
    correlationId: "telegram-turn",
    text,
  });
  const event = await receive(iterator, "turn-completed");
  expect(event).toMatchObject({ turnId, correlationId: "telegram-turn" });
  return event;
}

function completed(event: AdapterEvent) {
  expect(event.outcome).toBe("completed");
  return JSON.parse(event.text ?? "") as {
    resume: boolean;
    input: string;
    inputId: string;
    pid: number;
    session: string;
    toolPid?: number;
    tokenPresent: boolean;
    args: string[];
    answers?: Record<string, string>;
    permission?: string;
  };
}

it("waits for the owned tool process to stop before releasing the worker", async () => {
  const ctx = await setup("danger-full-access");
  const { toolPid } = completed(await turn(ctx.adapter, "tool-process"));
  expect(ctx.store.getCursor("claudecode-process")).toContain('"marker":');
  if (!toolPid)
    throw new Error("The Claude fixture did not launch a tool process");
  expect(await processState(toolPid)).toBeDefined();
  await ctx.adapter.close();
  expect([undefined, "Z", "X"]).toContain(await processState(toolPid));
  await expect(assertClaudeProcessExited(ctx.store)).resolves.toBeUndefined();
});

it("passes prompts through stdin and resumes only its saved Claude conversation", async () => {
  vi.stubEnv("THC_TEST_CLAUDE_TOKEN", "test-credential");
  const ctx = await setup();
  expect(ctx.store.getCursor("claudecode-process")).toBeUndefined();
  const text = "--help\nkeep this prompt out of argv";
  const first = completed(await turn(ctx.adapter, text));
  expect(first).toMatchObject({
    resume: false,
    input: text,
    session: ctx.sessionId,
    tokenPresent: false,
  });
  expect(first.args.some((arg) => arg.includes(text))).toBe(false);
  const warm = completed(await turn(ctx.adapter, "second turn"));
  expect(warm).toMatchObject({
    pid: first.pid,
    resume: false,
    session: ctx.sessionId,
  });
  expect(warm.inputId).not.toBe(first.inputId);

  await ctx.adapter.close();
  const resumed = track(await claudeCodeHarness.open(ctx));
  const followup = completed(await turn(resumed, "follow-up"));
  expect(followup).toMatchObject({ resume: true, session: ctx.sessionId });
  expect(followup.pid).not.toBe(first.pid);

  const fresh = track(await claudeCodeHarness.fresh(ctx));
  const newSession = await fresh.newSession();
  expect(newSession.id).not.toBe(ctx.sessionId);
  expect(
    claudeCodeHarness.externalId(
      claudeCodeHarness.describe(fresh, newSession.id),
    ),
  ).toBe(newSession.id);
  await resumed.close();
  expect(completed(await turn(fresh, "fresh"))).toMatchObject({
    resume: false,
    session: newSession.id,
  });
});

it("interrupts a running child and refuses another owner until it exits", async () => {
  const ctx = await setup();
  const before = completed(await turn(ctx.adapter, "before stop"));
  const iterator = ctx.adapter.observe()[Symbol.asyncIterator]();
  const { turnId } = await ctx.adapter.submit({
    correlationId: "stop",
    text: "hold",
  });
  await receive(iterator, "progress");
  await expect(assertClaudeProcessExited(ctx.store)).rejects.toThrow(
    /still running/u,
  );
  await expect(
    ctx.adapter.submit({ correlationId: "extra", text: "extra" }),
  ).rejects.toThrow(/not idle/u);
  await ctx.adapter.interrupt(turnId ?? "");
  expect(await receive(iterator, "turn-completed")).toMatchObject({
    outcome: "interrupted",
    correlationId: "stop",
    turnId,
  });
  expect(await ctx.adapter.pendingState?.()).toBe("none");
  expect(completed(await turn(ctx.adapter, "next")).pid).toBe(before.pid);
});

it("reports authentication failures without treating an error result as a reply", async () => {
  const { adapter } = await setup();
  const event = await turn(adapter, "auth");
  expect(event).toMatchObject({
    outcome: "failed",
    errorCode: "authenticationRequired",
  });
  expect(event.text).toBeUndefined();
});

function expectFlag(args: string[], flag: string): string {
  const matches = args.filter(
    (arg) => arg === flag || arg.startsWith(flag + "="),
  );
  expect(matches).toHaveLength(1);
  const match = matches[0] ?? "";
  return match === flag
    ? (args[args.indexOf(match) + 1] ?? "")
    : match.slice(flag.length + 1);
}

it.each([
  { sandbox: "read-only", mode: "dontAsk", tools: ["Read", "Glob", "Grep"] },
  {
    sandbox: "workspace-write",
    mode: "acceptEdits",
    tools: ["Read", "Glob", "Grep", "Edit", "Write", "AskUserQuestion"],
  },
] as const)(
  "enforces the restricted tool policy for $sandbox",
  async ({ sandbox, mode, tools }) => {
    const { adapter, directory } = await setup(sandbox, true);
    const { args } = completed(await turn(adapter, "check flags"));
    expect(args).toEqual(
      expect.arrayContaining([
        "--restricted",
        "--strict-mcp-config",
        "--disable-slash-commands",
      ]),
    );
    expect(expectFlag(args, "--permission-mode")).toBe(mode);
    expect(expectFlag(args, "--tools").split(",").sort()).toEqual(
      [...tools].sort(),
    );
    expect(expectFlag(args, "--disallowedTools")).toBe("mcp__*");
    const settings = JSON.parse(expectFlag(args, "--settings")) as {
      permissions?: { deny?: unknown };
    };
    expect(settings.permissions?.deny).toEqual(
      expect.arrayContaining([
        "Edit(./.thc/**)",
        `Read(/${join(directory, "bot-token")})`,
        `Edit(/${join(directory, "bot-token")})`,
      ]),
    );
    expect(adapter.capabilities.has("approve")).toBe(
      sandbox === "workspace-write",
    );
  },
);

it("keeps explicit full access separate from the restricted tool policy", async () => {
  const { adapter } = await setup("danger-full-access");
  const { args } = completed(await turn(adapter, "check flags"));
  expect(expectFlag(args, "--permission-mode")).toBe("bypassPermissions");
  expect(args).toContain("--allow-dangerously-skip-permissions");
  expect(args).toContain("--disable-slash-commands");
  expect(args).not.toContain("--restricted");
  expect(args).not.toContain("--strict-mcp-config");
});

it("ignores a repeated terminal frame while another turn is active", async () => {
  const { adapter } = await setup();
  const first = completed(await turn(adapter, "first turn"));
  await turn(adapter, "second turn");
  const second = completed(await turn(adapter, "duplicate-result"));
  expect(second).toMatchObject({ pid: first.pid, input: "duplicate-result" });
  expect(second.inputId).not.toBe(first.inputId);
});

it("waits for worker exit when the worker error has no input ID, then resumes", async () => {
  const ctx = await setup();
  const first = completed(await turn(ctx.adapter, "before crash"));
  expect(await turn(ctx.adapter, "crash")).toMatchObject({
    outcome: "failed",
    errorCode: "processFailed",
  });
  const next = completed(await turn(ctx.adapter, "after crash"));
  expect(next).toMatchObject({
    resume: true,
    session: ctx.sessionId,
    input: "after crash",
  });
  expect(next.pid).not.toBe(first.pid);
});

it("does not create a fresh transcript for a previously started session with missing history", async () => {
  const ctx = await setup();
  ctx.store.setCursor("claudecode-started", ctx.sessionId);
  expect(await turn(ctx.adapter, "follow-up")).toMatchObject({
    outcome: "failed",
    errorCode: "sessionNotFound",
  });
  expect(ctx.store.getCursor("claudecode-process")).toBeUndefined();
});

it("refuses prompt handoff when the worker reports an unsupported version", async () => {
  vi.stubEnv("THC_TEST_CLAUDE_WORKER_VERSION", "2.1.338");
  const ctx = await setup();
  expect(await turn(ctx.adapter, "first prompt")).toMatchObject({
    outcome: "failed",
    errorCode: "versionMismatch",
  });
  expect(ctx.store.getCursor("claudecode-started")).toBeUndefined();
  await expect(assertClaudeProcessExited(ctx.store)).resolves.toBeUndefined();
});

async function ask(adapter: HarnessAdapter, text = "question") {
  const events = adapter.observe()[Symbol.asyncIterator]();
  const { turnId } = await adapter.submit({
    correlationId: "ask",
    text,
  });
  const request = await receive(events, "question-requested");
  const question = request.questions?.[0];
  if (!question || !request.requestId || !turnId)
    throw new Error("Expected a pending Claude question");
  expect(request).toMatchObject({ correlationId: "ask", turnId });
  const reply: ApprovalDecision = {
    requestId: request.requestId,
    decision: {
      kind: "answers",
      answers: { [question.id]: { answers: ["Build"] } },
    },
  };
  return { events, question, reply, turnId };
}

it.each(["workspace-write", "danger-full-access"] as const)(
  "round trips a supported question in %s",
  async (sandbox) => {
    const { adapter } = await setup(sandbox);
    const { events, question, reply } = await ask(adapter);
    expect(question).toMatchObject({
      question: "What should Claude do?",
      isSecret: false,
      options: [{ label: "Build" }, { label: "Review" }],
    });
    await adapter.approve(reply);
    expect(completed(await receive(events, "turn-completed"))).toMatchObject({
      permission: "allow",
      answers: { "What should Claude do?": "Build" },
    });
  },
);

it("denies unsupported question formats without waiting for Telegram", async () => {
  const { adapter } = await setup("workspace-write");
  expect(completed(await turn(adapter, "invalid-question")).permission).toBe(
    "deny",
  );
});

it("keeps the exact SDK question text as the answer key", async () => {
  const { adapter } = await setup("workspace-write");
  const { events, reply } = await ask(adapter, "padded-question");
  await adapter.approve(reply);
  expect(completed(await receive(events, "turn-completed")).answers).toEqual({
    " What should Claude do? ": "Build",
  });
});

it("cancels the pending question on stop and rejects a late answer", async () => {
  const { adapter } = await setup("workspace-write");
  const { events, reply, turnId } = await ask(adapter);
  await adapter.interrupt(turnId);
  expect(await receive(events, "turn-completed")).toMatchObject({
    outcome: "interrupted",
    turnId,
  });
  await expect(adapter.approve(reply)).rejects.toThrow();
  expect(completed(await turn(adapter, "after question")).input).toBe(
    "after question",
  );
});
