import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadClaudeSdk } from "../../src/adapters/claudecode/index.js";
import { processIdentity } from "../../src/core/agy-attach.js";
import { parseConfig } from "../../src/core/config.js";
import { claudeCodeHarness } from "../../src/harnesses/claudecode.js";
import type { HarnessContext } from "../../src/harnesses/contract.js";
import { openStore } from "../../src/store/index.js";
import { fakeClaudeExecutable } from "../fakes/claudecode.js";

vi.mock(import("../../src/adapters/claudecode/index.js"), async (original) => {
  const adapter = await original();
  return { ...adapter, loadClaudeSdk: vi.fn(adapter.loadClaudeSdk) };
});

let context: HarnessContext;
let executable: string;

beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), "thc-claude-harness-"));
  executable = join(directory, "fake claude");
  context = {
    directory,
    config: parseConfig({
      harness: "claudecode",
      claudecode: { executable },
      token: { env: "THC_TEST_CLAUDE_TOKEN" },
      allowlist: [1],
      sandbox: "read-only",
    }),
    store: openStore(":memory:"),
  };
});

afterEach(async () => {
  vi.unstubAllEnvs();
  context.store.close();
  await rm(context.directory, { recursive: true, force: true });
});

it("does not hand off a prompt when the worker selects API authentication", async () => {
  vi.stubEnv("THC_TEST_CLAUDE_WORKER_AUTH", "api");
  await writeFile(executable, fakeClaudeExecutable, { mode: 0o700 });
  const adapter = await claudeCodeHarness.open(context);
  try {
    const observed = adapter.observe()[Symbol.asyncIterator]();
    await adapter.submit({ correlationId: "first-turn", text: "fixture" });
    expect(await observed.next()).toMatchObject({
      value: {
        kind: "turn-completed",
        outcome: "failed",
        errorCode: "authenticationRequired",
      },
    });
    expect(context.store.getCursor("claudecode-started")).toBeUndefined();
  } finally {
    await adapter.close();
  }
});

it("accepts a worker that Claude Code updated after the version probe", async () => {
  vi.stubEnv("THC_TEST_CLAUDE_WORKER_VERSION", "2.2.0");
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(context.directory, "claude-config"));
  vi.stubEnv("CLAUDE_CODE_PROJECT_DIR_NAME", undefined);
  await writeFile(executable, fakeClaudeExecutable, { mode: 0o700 });
  const adapter = await claudeCodeHarness.open(context);
  try {
    const { id } = await adapter.newSession();
    claudeCodeHarness.persist(adapter, context.store, id);
    await adapter.submit({ correlationId: "first-turn", text: "fixture" });
    let outcome: string | undefined;
    for await (const event of adapter.observe()) {
      if (event.kind !== "turn-completed") continue;
      outcome = event.outcome;
      break;
    }
    expect(outcome).toBe("completed");
  } finally {
    await adapter.close();
  }
});

it("rejects an executable in the editable workspace before checking its version", async () => {
  const config = parseConfig({ ...context.config, sandbox: "workspace-write" });
  await installUnsupportedClaude();
  await expect(
    claudeCodeHarness.preflight?.(context.directory, config),
  ).rejects.toThrow(/outside the editable project/u);
});

it("refuses an unrepresentable literal token path before launching a restricted worker", async () => {
  const file = join(context.directory, "input[1].txt");
  await writeFile(file, "fixture", { mode: 0o600 });
  const config = parseConfig({ ...context.config, token: { file } });
  await expect(
    claudeCodeHarness.preflight?.(context.directory, config),
  ).rejects.toThrow(/permission pattern characters/u);
});

async function installUnsupportedClaude(): Promise<void> {
  await writeFile(
    executable,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo '2.1.336 (Claude Code)'
else
  touch worker-started
fi
`,
    { mode: 0o700 },
  );
}

it("reports the required version when the configured executable is unavailable or incompatible", async () => {
  const { directory, config } = context;
  await expect(
    claudeCodeHarness.preflight?.(directory, config),
  ).rejects.toThrow(
    /Use Claude Code 2\.1\.337 or later .* and run thc doctor/u,
  );
  await installUnsupportedClaude();
  await expect(
    claudeCodeHarness.preflight?.(directory, config),
  ).rejects.toThrow(
    /Use Claude Code 2\.1\.337 or later .* and run thc doctor/u,
  );
});

it("reports an unavailable SDK after verifying the configured executable", async () => {
  await writeFile(executable, fakeClaudeExecutable, { mode: 0o700 });
  vi.mocked(loadClaudeSdk).mockRejectedValueOnce(new Error("SDK unavailable"));
  await expect(
    claudeCodeHarness.preflight?.(context.directory, context.config),
  ).rejects.toThrow(/Claude Agent SDK is unavailable.*run thc doctor/u);
});

it("rejects a first turn when Claude is incompatible before launching a worker", async () => {
  await installUnsupportedClaude();
  const adapter = await claudeCodeHarness.open(context);
  try {
    const observed = adapter.observe()[Symbol.asyncIterator]();
    const { turnId } = await adapter.submit({
      correlationId: "first-turn",
      text: "Do not start a worker for this prompt",
    });
    expect(await observed.next()).toMatchObject({
      done: false,
      value: {
        kind: "turn-completed",
        correlationId: "first-turn",
        turnId,
        outcome: "failed",
        errorCode: "versionMismatch",
      },
    });
    await expect(
      stat(join(context.directory, "worker-started")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(context.store.getCursor("claudecode-started")).toBeUndefined();
  } finally {
    await adapter.close();
  }
});

it("refuses to open a replacement while the saved legacy owner is alive", async () => {
  const adapter = await claudeCodeHarness.open(context);
  const owner = await processIdentity(process.pid);
  if (!owner) throw new Error("Missing fixture process identity");
  context.store.setCursor("claudecode-process", JSON.stringify(owner));

  try {
    await expect(claudeCodeHarness.open(context)).rejects.toThrow(
      /A previous Claude Code process .* is still running/u,
    );
    const observed = adapter.observe()[Symbol.asyncIterator]();
    const { turnId } = await adapter.submit({
      correlationId: "previous-worker",
      text: "Wait for the previous worker",
    });
    expect(await observed.next()).toMatchObject({
      done: false,
      value: {
        kind: "turn-completed",
        correlationId: "previous-worker",
        turnId,
        outcome: "failed",
        errorCode: "processCleanupFailed",
      },
    });
  } finally {
    await adapter.close();
  }
});

it("requires a session ID for the first persistence and keeps the saved ID on later updates", async () => {
  const { store } = context;
  const adapter = await claudeCodeHarness.fresh(context);
  try {
    expect(() => {
      claudeCodeHarness.persist(adapter, store);
    }).toThrow("Claude Code session ID is required before persistence");
    expect(store.getCursor("adapter-descriptor")).toBeUndefined();

    const { id } = await adapter.newSession();
    claudeCodeHarness.persist(adapter, store, id);
    const descriptor = store.getCursor("adapter-descriptor");
    expect(descriptor).toBe(claudeCodeHarness.describe(adapter, id));
    claudeCodeHarness.persist(adapter, store);
    expect(store.getCursor("adapter-descriptor")).toBe(descriptor);
  } finally {
    await adapter.close();
  }
});

it("preserves the system error from a failed Claude version probe", async () => {
  const adapter = await claudeCodeHarness.open(context);
  try {
    const observed = adapter.observe()[Symbol.asyncIterator]();
    await adapter.submit({ correlationId: "missing-cli", text: "fixture" });
    expect(await observed.next()).toMatchObject({
      value: {
        kind: "turn-completed",
        outcome: "failed",
        errorCode: "processFailed",
        diagnostics: { stage: "launch", errno: "ENOENT" },
      },
    });
  } finally {
    await adapter.close();
  }
});

it("recommends signing in without treating turn failures as service or session loss", async () => {
  const { config } = context;
  const failure = new Error("Claude Code could not complete the turn");
  expect(claudeCodeHarness.loginCommand?.(config)).toBe(
    `'${executable}' auth login`,
  );
  expect(claudeCodeHarness.sessionLost(failure, "saved-session", config)).toBe(
    false,
  );
  expect(claudeCodeHarness.mayStartService(failure, config)).toBe(false);
  expect(claudeCodeHarness.serviceDown(failure, config)).toBe(false);
  await expect(claudeCodeHarness.probeSearch(context)).rejects.toThrow(
    "Claude Code does not support an agent search probe",
  );
});
