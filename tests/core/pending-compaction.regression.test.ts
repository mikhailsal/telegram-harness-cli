import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AdapterEvent } from "../../src/adapters/contract.js";
import { catalog } from "../../src/channels/index.js";
import { setup } from "./stop-status-fixture.js";

type Fixture = ReturnType<typeof setup>;
let f: Fixture;
let rotate: ReturnType<typeof vi.fn>;

beforeEach(() => {
  f = setup();
  f.store.transitionTurn(f.id, "active", "completed", { result: "" });
  rotate = vi.fn().mockResolvedValue(undefined);
  Object.assign(f.context, { rotateSession: rotate });
  Object.assign(f.context.adapter, {
    capabilities: new Set(["compact"]),
    compact: () => Promise.resolve(),
  });
});
afterEach(async () => {
  await f.engine.close();
  f.store.close();
  vi.useRealTimers();
});

/** One Telegram batch, handled before any event of the agent. */
function batch(...commands: string[]): Promise<void> {
  const events = commands.map((command, index) => ({
    ...f.command,
    command,
    updateId: index + 1,
    messageId: index + 1,
  }));
  return f.engine.accept(events, events.length + 1);
}
function compaction(
  kind: AdapterEvent["kind"],
  extra: Partial<AdapterEvent> = {},
): Promise<void> {
  return f.engine.event({
    kind,
    sessionId: "s",
    turnId: "compact",
    cursor: `compact/${kind}`,
    ...extra,
  });
}
function texts(): unknown[] {
  return [...f.api.messages.values()].map(
    (message) => (message as { text?: unknown }).text,
  );
}

it("stops a compaction when /stop comes before its first event", async () => {
  await batch("compact", "stop");
  expect(f.interrupt).not.toHaveBeenCalled();
  await compaction("turn-started");
  expect(f.interrupt).toHaveBeenCalledExactlyOnceWith("compact");
  await compaction("turn-completed", { outcome: "interrupted" });
  expect(f.store.listTurns(["cancelled"])).toMatchObject([
    { externalTurnId: "compact" },
  ]);
  expect(texts()).toEqual([]);
});

it("starts a new session only after the compaction before it", async () => {
  await batch("compact", "new");
  await compaction("turn-started");
  await compaction("progress", { progress: { kind: "compacting" } });
  expect(rotate).not.toHaveBeenCalled();
  await compaction("turn-completed", { outcome: "completed" });
  expect(rotate).toHaveBeenCalledExactlyOnceWith(2);
  expect(texts()).toContain(catalog.en.newStarted);
  expect(f.interrupt).not.toHaveBeenCalled();
});

it("does not stop a later task with a /stop that is used up", async () => {
  await batch("compact", "stop");
  await compaction("turn-started");
  await compaction("turn-completed", { outcome: "interrupted" });
  await compaction("turn-started", { turnId: "later", cursor: "later/start" });
  expect(f.interrupt).toHaveBeenCalledOnce();
});

it("does not wait forever for a compaction that never starts", async () => {
  await batch("compact", "new");
  await f.engine.tick();
  expect(rotate).not.toHaveBeenCalled();
  vi.setSystemTime(Date.now() + 31_000);
  await f.engine.tick();
  expect(rotate).toHaveBeenCalledOnce();
});

it("stops waiting for the compaction after a reconnect", async () => {
  await batch("compact", "new");
  await f.engine.recover([]);
  expect(rotate).toHaveBeenCalledOnce();
});
