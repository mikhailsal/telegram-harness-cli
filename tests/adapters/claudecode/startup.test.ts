import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  ClaudeCodeAdapter,
  type ClaudeCodeOptions,
} from "../../../src/adapters/claudecode/index.js";
import * as claudeProcess from "../../../src/adapters/claudecode/process.js";
import { fakeClaudeExecutable, processState } from "../../fakes/claudecode.js";

const resumeFailure = String.raw`#!/usr/bin/env node
const { randomUUID } = require("node:crypto");
const { createInterface } = require("node:readline");
const args = process.argv.slice(2);
const session = args[args.indexOf("--session-id") + 1];
const lines = createInterface({ input: process.stdin });
lines.once("line", () => {
  process.stdout.write(JSON.stringify({
    type: "result",
    uuid: randomUUID(),
    session_id: session,
    subtype: "error_during_execution",
    is_error: true,
    startup_failure_reason: "resume_target_not_found",
    num_turns: 0,
  }) + "\n");
});
`;

const cleanups: (() => Promise<void>)[] = [];
const privateStderr = "private diagnostic fixture";

afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

async function setup(
  executableSource: string,
  hooks: Partial<Pick<ClaudeCodeOptions, "beforeSpawn" | "onSpawn">> = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "thc-claude-startup-"));
  const executable = join(directory, "claude");
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(directory, "claude-config"));
  vi.stubEnv("CLAUDE_CODE_PROJECT_DIR_NAME", undefined);
  const replaceExecutable = (source: string) =>
    writeFile(executable, source, { mode: 0o700 });
  await replaceExecutable(executableSource);

  const onHandoff = vi.fn();
  const adapter = new ClaudeCodeAdapter({
    cwd: directory,
    env: { ...process.env },
    executable,
    policy: { permissionMode: "dontAsk" },
    version: "2.1.337",
    beforeSpawn: vi.fn().mockResolvedValue(undefined),
    onSpawn: vi.fn(),
    wasHandedOff: () => false,
    onHandoff,
    ...hooks,
  });
  cleanups.push(() => adapter.close());
  return { adapter, onHandoff, replaceExecutable };
}

async function completion(adapter: ClaudeCodeAdapter) {
  for await (const event of adapter.observe()) {
    if (event.kind === "turn-completed") return event;
  }
  throw new Error("Expected a Claude turn completion");
}

async function submit(adapter: ClaudeCodeAdapter, correlationId: string) {
  const { turnId } = await adapter.submit({ correlationId, text: "fixture" });
  const event = await completion(adapter);
  expect(event).toMatchObject({ turnId, correlationId });
  return event;
}

// Value: protects=startup recovery; fails_when=a launch failure hands off a prompt or leaves the adapter stuck; why_new=existing crash coverage starts after handoff; seam=none
it.each([
  [
    "exits during startup",
    `#!/usr/bin/env node\nprocess.stderr.write(${JSON.stringify(privateStderr)}, () => process.exit(17));\n`,
    { exitCode: 17 },
  ],
  [
    "cannot be spawned",
    "#!/nonexistent/thc-claude-test-interpreter\n",
    { errno: "ENOENT" },
  ],
] as const)(
  "rejects the turn when the worker %s and launches again",
  async (_, source, cause) => {
    const { adapter, onHandoff, replaceExecutable } = await setup(source);
    const failure = await submit(adapter, "startup-failure");
    expect(failure).toMatchObject({
      outcome: "failed",
      errorCode: "processFailed",
      diagnostics: {
        stage: "initialize",
        ...cause,
      },
    });
    expect(typeof failure.diagnostics?.stderrBytes).toBe("number");
    expect(JSON.stringify(failure)).not.toContain(privateStderr);
    expect(onHandoff).not.toHaveBeenCalled();

    await replaceExecutable(fakeClaudeExecutable);
    expect(await submit(adapter, "after-exit")).toMatchObject({
      outcome: "completed",
    });
    expect(onHandoff).toHaveBeenCalledOnce();
  },
);

it("records the startup deadline when launch times out", async () => {
  const { adapter } = await setup(fakeClaudeExecutable, {
    beforeSpawn: () =>
      Promise.reject(new claudeProcess.ClaudeTimeoutError(5_000)),
  });
  expect(await submit(adapter, "launch-timeout")).toMatchObject({
    outcome: "failed",
    errorCode: "processFailed",
    diagnostics: { stage: "launch", timeoutMs: 5_000 },
  });
});

// Value: protects=resume diagnosis before sending; fails_when=a startup result loses its missing-session error; why_new=existing missing-history case stops before SDK launch; seam=none
it("reports the worker's missing-session diagnostic before prompt handoff", async () => {
  const { adapter, onHandoff } = await setup(resumeFailure);
  expect(await submit(adapter, "missing-session")).toMatchObject({
    outcome: "failed",
    errorCode: "sessionNotFound",
    diagnostics: { stage: "result", startupReason: "resume_target_not_found" },
  });
  expect(onHandoff).not.toHaveBeenCalled();
});

// Value: protects=verified cleanup on a failed ownership write; fails_when=a rejected write hands off input or leaves the worker alive; why_new=the launch fixture usually records ownership successfully; seam=ownership callback
it("cleans up the verified worker when ownership persistence fails", async () => {
  const stopGroup = vi.spyOn(claudeProcess, "stopClaudeGroup");
  const onSpawn = vi.fn<ClaudeCodeOptions["onSpawn"]>(() => {
    throw new Error("Ownership persistence failed");
  });
  const { adapter, onHandoff } = await setup(fakeClaudeExecutable, { onSpawn });

  expect(await submit(adapter, "ownership-write")).toMatchObject({
    outcome: "failed",
    errorCode: "processFailed",
  });
  expect(onHandoff).not.toHaveBeenCalled();
  const owner = onSpawn.mock.calls[0]?.[0];
  if (!owner?.start) throw new Error("Missing verified worker");
  expect(stopGroup).toHaveBeenCalledWith(owner);
  expect([undefined, "Z", "X"]).toContain(await processState(owner.pid));
});

// Value: protects=interrupt before startup; fails_when=a cancelled first turn reaches the worker; why_new=existing stops wait until the prompt is running; seam=launch callback
it("interrupts a queued turn before launch and refuses terminal attach", async () => {
  const waiting: PromiseWithResolvers<void> = Promise.withResolvers();
  const entered: PromiseWithResolvers<void> = Promise.withResolvers();
  const onSpawn = vi.fn();
  const { adapter, onHandoff } = await setup(fakeClaudeExecutable, {
    beforeSpawn() {
      entered.resolve();
      return waiting.promise;
    },
    onSpawn,
  });

  try {
    await expect(adapter.attach()).rejects.toMatchObject({
      name: "UnsupportedCapabilityError",
    });
    const { turnId } = await adapter.submit({
      correlationId: "interrupt-before-launch",
      text: "fixture",
    });
    await entered.promise;
    await adapter.interrupt(turnId);
    expect(await completion(adapter)).toMatchObject({
      correlationId: "interrupt-before-launch",
      outcome: "interrupted",
    });
    expect(onSpawn).not.toHaveBeenCalled();
    expect(onHandoff).not.toHaveBeenCalled();

    waiting.resolve();
    expect(await submit(adapter, "after-interrupt")).toMatchObject({
      outcome: "completed",
    });
    expect(onSpawn).toHaveBeenCalledOnce();
    expect(onHandoff).toHaveBeenCalledOnce();
  } finally {
    waiting.resolve();
  }
});
