import { expect, it } from "vitest";
import { createAdapter, submit, until } from "./fixture.ts";

const fixture = "turn-and-denied-write";

it("waits for a pending steer when the original prompt fails", async () => {
  const context = await createAdapter(fixture, "original-failed-steer");
  try {
    await context.adapter.newSession();
    const first = await submit(context.adapter, "first");
    await expect(
      context.adapter.steer(
        { correlationId: "follow", text: "follow" },
        first.turnId,
      ),
    ).resolves.toBe("pending");
    const completed = await until(context.events, "turn-completed");
    expect(completed.event.outcome).toBe("completed");
    expect(completed.seen).toContainEqual(
      expect.objectContaining({ kind: "input", correlationId: "follow" }),
    );
  } finally {
    await context.close();
  }
});

it("does not requeue an auth-rejected prompt after remote activity", async () => {
  const context = await createAdapter(fixture, "auth-touched");
  try {
    await context.adapter.newSession();
    await submit(context.adapter, "touched");
    const hold = await until(context.events, "submit-auth-required");
    expect(hold.event.correlationId).toBeUndefined();
    expect(hold.seen.some((event) => event.kind === "turn-completed")).toBe(
      false,
    );
    const completed = await until(context.events, "turn-completed");
    expect(completed.event.outcome).toBe("failed");
    expect((await until(context.events, "error")).event.errorCode).toBe(
      "authenticationRequired",
    );
  } finally {
    await context.close();
  }
});

it("keeps the completed original answer before reporting steer auth", async () => {
  const context = await createAdapter(fixture, "late-steer-auth");
  try {
    await context.adapter.newSession();
    const first = await submit(context.adapter, "first");
    await until(context.events, "progress");
    await context.adapter.steer(
      { correlationId: "follow", text: "follow" },
      first.turnId,
    );
    const auth = await until(context.events, "submit-auth-required");
    expect(auth.event.correlationId).toBe("follow");
    const completed = await until(context.events, "turn-completed");
    expect(completed.event).toMatchObject({ outcome: "completed" });
    expect(completed.seen).toContainEqual(
      expect.objectContaining({ kind: "output", text: "original answer" }),
    );
    expect((await until(context.events, "error")).event.errorCode).toBe(
      "authenticationRequired",
    );
  } finally {
    await context.close();
  }
});

it("interrupts a steer that may have run before authentication failed", async () => {
  const context = await createAdapter(fixture, "touched-steer-auth");
  try {
    await context.adapter.newSession();
    const first = await submit(context.adapter, "first");
    await context.adapter.steer(
      { correlationId: "follow", text: "follow" },
      first.turnId,
    );
    const drop = await until(context.events, "error");
    expect(drop.seen).toContainEqual(
      expect.objectContaining({
        kind: "turn-completed",
        correlationId: "follow",
        outcome: "interrupted",
      }),
    );
    expect(drop.seen).toContainEqual(
      expect.objectContaining({
        kind: "turn-completed",
        correlationId: "first",
        outcome: "completed",
      }),
    );
    expect(
      drop.seen.some(
        (event) =>
          event.kind === "steer-rejected" ||
          (event.kind === "submit-auth-required" &&
            event.correlationId === "follow"),
      ),
    ).toBe(false);
  } finally {
    await context.close();
  }
});

it("requeues a new untouched steer after activity on an earlier rejected steer", async () => {
  const context = await createAdapter(fixture, "repeat-steer-auth");
  try {
    await context.adapter.newSession();
    const first = await submit(context.adapter, "first");
    await context.adapter.steer(
      { correlationId: "earlier", text: "earlier" },
      first.turnId,
    );
    expect((await until(context.events, "turn-completed")).event).toMatchObject(
      { correlationId: "earlier", outcome: "interrupted" },
    );
    await context.adapter.steer(
      { correlationId: "later", text: "later" },
      first.turnId,
    );
    expect(
      (await until(context.events, "submit-auth-required")).event.correlationId,
    ).toBe("later");
  } finally {
    await context.close();
  }
});

it("preserves an original auth-rejected prompt and reports an in-flight steer as interrupted", async () => {
  const context = await createAdapter(fixture, "auth-while-steering");
  try {
    await context.adapter.newSession();
    const first = await submit(context.adapter, "first");
    await context.adapter.steer(
      { correlationId: "follow", text: "follow" },
      first.turnId,
    );
    expect(
      (await until(context.events, "submit-auth-required")).event.correlationId,
    ).toBe("first");
    const drop = await until(context.events, "error");
    expect(
      drop.seen.filter((event) => event.kind === "turn-completed"),
    ).toEqual([
      expect.objectContaining({
        correlationId: "follow",
        outcome: "interrupted",
      }),
    ]);
  } finally {
    await context.close();
  }
});
