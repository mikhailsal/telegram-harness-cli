import assert from "node:assert/strict";
import { expect, it } from "vitest";
import { SteerRejectedError } from "../../../src/adapters/contract.ts";
import { createAdapter, submit, until } from "./fixture.ts";
const fresh = "turn-and-denied-write";
const saved = "kill-resume-load";
const savedId = "0f2d30f2-4ba2-47df-a39b-b01d6a21914e";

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

it("preserves the original result when ACP definitively rejects a pending steer", async () => {
  const context = await createAdapter(
    fresh,
    "rejected-steer",
    undefined,
    undefined,
    "auto",
  );
  try {
    await context.adapter.newSession();
    const first = await submit(context.adapter, "first");
    await expect(
      context.adapter.steer(
        { correlationId: "follow", text: "follow" },
        first.turnId,
      ),
    ).resolves.toBe("pending");
    const rejected = await until(context.events, "steer-rejected");
    expect(rejected.event).toMatchObject({
      turnId: first.turnId,
      correlationId: "follow",
    });
    const completion = await until(context.events, "turn-completed");
    expect(completion.event).toMatchObject({
      turnId: first.turnId,
      outcome: "completed",
      correlationId: "first",
    });
    expect(
      completion.seen.some(
        (event) => event.kind === "input" && event.correlationId === "follow",
      ),
    ).toBe(false);
  } finally {
    await context.close();
  }
});

it("denies an unauthorized tool before creating a Telegram approval card", async () => {
  const context = await createAdapter(fresh, "", undefined, (tool) =>
    Promise.resolve(tool.name !== "write_file"),
  );
  try {
    await context.adapter.newSession();
    await submit(context.adapter, "ping");
    await until(context.events, "turn-completed");
    await submit(context.adapter, "write");
    const completion = await until(context.events, "turn-completed");
    expect(
      completion.seen.some((event) => event.kind === "approval-requested"),
    ).toBe(false);
  } finally {
    await context.close();
  }
});

it("emits auth recovery events in order and closes the ACP child", async () => {
  const context = await createAdapter(fresh, "prompt-auth");
  try {
    await context.adapter.newSession();
    await submit(context.adapter, "auth-turn");
    const auth = await until(context.events, "submit-auth-required");
    expect(auth.event).toMatchObject({
      correlationId: "auth-turn",
      errorCode: "authenticationRequired",
    });
    const error = await until(context.events, "error");
    expect(error.event.errorCode).toBe("authenticationRequired");
    expect(error.seen.some((event) => event.kind === "turn-completed")).toBe(
      false,
    );
    expect(await context.adapter.pendingState()).toBe("unknown");
  } finally {
    await context.close();
  }
});

it("normalizes an unavailable configured model before prompt dispatch", async () => {
  const context = await createAdapter(fresh, "model-reject");
  try {
    await context.adapter.newSession();
    const result = await context.adapter.submit({
      correlationId: "missing-model",
      text: "must not reach prompt",
      settings: { model: "removed" },
    });
    const error = await until(context.events, "turn-error");
    expect(error.event).toMatchObject({
      turnId: result.turnId,
      errorCode: "modelNotFound",
    });
    expect((await until(context.events, "turn-completed")).event).toMatchObject(
      {
        turnId: result.turnId,
        outcome: "failed",
      },
    );
  } finally {
    await context.close();
  }
});

it("keeps an already-ended original result until late steer rejection", async () => {
  const context = await createAdapter(fresh, "late-rejected-steer");
  try {
    await context.adapter.newSession();
    const first = await submit(context.adapter, "first");
    await expect(
      context.adapter.steer(
        { correlationId: "follow", text: "follow" },
        first.turnId,
      ),
    ).resolves.toBe("pending");
    const rejected = await until(context.events, "steer-rejected");
    const completed = await until(context.events, "turn-completed");
    expect(rejected.event.correlationId).toBe("follow");
    expect(completed.event).toMatchObject({
      correlationId: "first",
      outcome: "completed",
    });
  } finally {
    await context.close();
  }
});

it("cancels a stale permission when an accepted steer replaces its generation", async () => {
  const context = await createAdapter(fresh, "stale-permission");
  try {
    await context.adapter.newSession();
    const first = await submit(context.adapter, "first");
    const pending = await until(context.events, "approval-requested");
    assert.ok(pending.event.requestId);
    await expect(
      context.adapter.steer(
        { correlationId: "follow", text: "follow" },
        first.turnId,
      ),
    ).resolves.toBe("pending");
    const completed = await until(context.events, "turn-completed");
    expect(completed.seen).toContainEqual(
      expect.objectContaining({
        kind: "approval-resolved",
        requestId: pending.event.requestId,
      }),
    );
    expect(completed.seen).toContainEqual(
      expect.objectContaining({ kind: "input", correlationId: "follow" }),
    );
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
