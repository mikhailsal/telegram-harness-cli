import assert from "node:assert/strict";
import { chmod, copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { AcpAdapter } from "../../../src/adapters/agy-acp/index.ts";
import {
  SteerRejectedError,
  type AdapterEvent,
} from "../../../src/adapters/contract.ts";

const fake = fileURLToPath(
  new URL("../../fakes/agy-acp-agent.ts", import.meta.url),
);
const fresh = "turn-and-denied-write";
const saved = "kill-resume-load";
const savedId = "0f2d30f2-4ba2-47df-a39b-b01d6a21914e";

async function createAdapter(fixture: string, mode = "", sessionId?: string) {
  const directory = await mkdtemp(join(tmpdir(), "thc-agy-acp-"));
  const executable = join(directory, "agy.ts");
  await copyFile(fake, executable);
  await chmod(executable, 0o700);
  const adapter = new AcpAdapter({
    cwd: directory,
    executable,
    stderrPath: join(directory, "acp.stderr"),
    args: [
      fileURLToPath(
        new URL(`../../fixtures/agy-acp/${fixture}.jsonl`, import.meta.url),
      ),
      mode,
    ],
    env: {
      ...process.env,
      THC_ACP_TEST_BOT_TOKEN: "test-only",
      THC_ACP_TEST_PRESERVED: "yes",
    },
    botTokenEnv: "THC_ACP_TEST_BOT_TOKEN",
    ...(sessionId === undefined ? {} : { sessionId }),
  });
  return {
    adapter,
    events: adapter.observe()[Symbol.asyncIterator](),
    async close() {
      await adapter.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

async function until(
  events: AsyncIterator<AdapterEvent>,
  kind: AdapterEvent["kind"],
) {
  const seen: AdapterEvent[] = [];
  for (;;) {
    const next = await events.next();
    if (next.done) throw new Error(`ACP stopped before ${kind}`);
    seen.push(next.value);
    if (next.value.kind === kind) return { event: next.value, seen };
  }
}

function submit(adapter: AcpAdapter, id: string) {
  return adapter.submit({ correlationId: id, text: id });
}

it("opens a session, emits the answer once, and answers a denied tool request", async () => {
  const context = await createAdapter(fresh);
  const { adapter, events } = context;
  try {
    expect(await adapter.pendingState()).toBe("unknown");
    await expect(adapter.newSession()).resolves.toEqual({
      id: "36190674-e502-4f42-be66-c1a02e9e9955",
    });
    expect(await adapter.currentSettings(new AbortController().signal)).toEqual(
      {
        model: "gemini-4-neon",
        effort: "high",
      },
    );
    const models = await adapter.listModels(new AbortController().signal);
    expect(models.map(({ id }) => id)).toContain("gemini-4-neon");
    await expect(adapter.attach()).rejects.toThrow("attach");
    const first = await submit(adapter, "ping");
    const answer = await until(events, "turn-completed");
    expect(answer.event).toMatchObject({
      turnId: first.turnId,
      outcome: "completed",
    });
    expect(
      answer.seen
        .filter((event) => event.kind === "output")
        .map((event) => event.text),
    ).toEqual(["PONG"]);
    await expect(submit(adapter, "ping")).rejects.toThrow("already submitted");
    await submit(adapter, "write");
    const { event } = await until(events, "approval-requested");
    await expect(submit(adapter, "overlap")).rejects.toThrow(
      "An ACP turn is active",
    );
    expect(await adapter.pendingState()).toBe("some");
    assert.ok(event.requestId);
    await adapter.approve({
      requestId: event.requestId,
      decision: { kind: "approval", approved: false },
    });
    expect((await until(events, "turn-completed")).seen).toContainEqual(
      expect.objectContaining({
        kind: "approval-resolved",
        requestId: event.requestId,
      }),
    );
    expect(await adapter.pendingState()).toBe("none");
  } finally {
    await context.close();
  }
});

it("cancels startup when the adapter closes before spawning", async () => {
  const context = await createAdapter(fresh);
  try {
    const starting = context.adapter.newSession();
    const cancellation = expect(starting).rejects.toThrow("closed");
    await context.adapter.close();
    await cancellation;
    await expect(context.adapter.newSession()).rejects.toThrow("closed");
    expect(await context.adapter.pendingState()).toBe("unknown");
  } finally {
    await context.close();
  }
});

it("resolves a pending permission when the restored session is interrupted", async () => {
  const context = await createAdapter(saved, "resume", savedId);
  const { adapter, events } = context;
  try {
    await adapter.reconcile();
    await submit(adapter, "previous");
    await until(events, "turn-completed");
    const current = await submit(adapter, "pending");
    const { event } = await until(events, "approval-requested");
    assert.ok(event.requestId);
    await adapter.interrupt(current.turnId);
    const { event: ending, seen } = await until(events, "turn-completed");
    expect(ending.outcome).toBe("interrupted");
    expect(seen).toContainEqual(
      expect.objectContaining({
        kind: "approval-resolved",
        requestId: event.requestId,
      }),
    );
    await expect(
      adapter.approve({
        requestId: event.requestId,
        decision: { kind: "approval", approved: true },
      }),
    ).rejects.toThrow("no longer pending");
  } finally {
    await context.close();
  }
});

it("fails session startup when the child requires authentication", async () => {
  const context = await createAdapter(fresh, "auth");
  try {
    await expect(context.adapter.newSession()).rejects.toMatchObject({
      code: -32000,
      message: "Authentication required",
    });
    await expect(submit(context.adapter, "auth")).rejects.toThrow(
      "Open the ACP session",
    );
  } finally {
    await context.close();
  }
});

it("rejects a resume response that identifies a different session", async () => {
  const context = await createAdapter(saved, "wrong-session", savedId);
  try {
    await expect(context.adapter.reconcile()).rejects.toThrow(
      "different session",
    );
  } finally {
    await context.close();
  }
});

it("answers an elicitation card using the ACP option value", async () => {
  const context = await createAdapter("elicitation", "button");
  try {
    await context.adapter.newSession();
    await submit(context.adapter, "ask");
    const { event } = await until(context.events, "question-requested");
    expect(event.questions?.[0]?.options?.map(({ label }) => label)).toEqual([
      "Red",
      "Blue",
    ]);
    assert.ok(event.requestId);
    await context.adapter.approve({
      requestId: event.requestId,
      decision: { kind: "answers", answers: { q1: { answers: ["Blue"] } } },
    });
    expect((await until(context.events, "output")).event.text).toBe("Blue");
    await until(context.events, "turn-completed");
  } finally {
    await context.close();
  }
});

it("keeps the turn open on steer and interrupts a later turn", async () => {
  const context = await createAdapter("steer-and-cancel");
  const { adapter, events } = context;
  try {
    await adapter.newSession();
    const first = await submit(adapter, "first");
    const permission = (await until(events, "approval-requested")).event;
    assert.ok(permission.requestId);
    await adapter.approve({
      requestId: permission.requestId,
      decision: { kind: "approval", approved: true },
    });
    await expect(
      adapter.steer({ correlationId: "wrong", text: "wrong" }, "stale"),
    ).rejects.toBeInstanceOf(SteerRejectedError);
    await adapter.steer(
      { correlationId: "steer", text: "steer" },
      first.turnId,
    );
    const answer = await until(events, "turn-completed");
    expect(answer.event.turnId).toBe(first.turnId);
    const outputs = answer.seen.filter((event) => event.kind === "output");
    expect(outputs).toHaveLength(1);
    expect(outputs[0]?.text).toContain("BANANA");
    const later = await submit(adapter, "later");
    const secondPermission = (await until(events, "approval-requested")).event;
    assert.ok(secondPermission.requestId);
    await adapter.approve({
      requestId: secondPermission.requestId,
      decision: { kind: "approval", approved: true },
    });
    await adapter.interrupt(later.turnId);
    expect((await until(events, "turn-completed")).event).toMatchObject({
      turnId: later.turnId,
      outcome: "interrupted",
    });
  } finally {
    await context.close();
  }
});

it.each(["resume", "load"])(
  "restores a session via %s without delivering replayed output",
  async (mode) => {
    const context = await createAdapter(saved, mode, savedId);
    try {
      await expect(context.adapter.reconcile()).resolves.toEqual([]);
      expect(await context.adapter.pendingState()).toBe("none");
      await expect(context.adapter.newSession()).resolves.toEqual({
        id: savedId,
      });
      await context.adapter.close();
      await expect(context.events.next()).resolves.toMatchObject({
        done: true,
      });
    } finally {
      await context.close();
    }
  },
);

it("reports a disconnected process without claiming the prompt completed", async () => {
  const context = await createAdapter(fresh, "crash");
  try {
    await context.adapter.newSession();
    await submit(context.adapter, "lost");
    const { seen } = await until(context.events, "error");
    expect(seen.map(({ kind }) => kind)).toEqual([
      "turn-started",
      "input",
      "error",
    ]);
    expect(await context.adapter.pendingState()).toBe("unknown");
  } finally {
    await context.close();
  }
});
