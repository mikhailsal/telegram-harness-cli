import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  readAgyAttach,
  requestAgyAttach,
  updateAgyAttach,
} from "../../src/core/agy-attach.js";
import { startBridge } from "../../src/core/runtime.js";
import { openStore } from "../../src/store/index.js";
import {
  channel,
  config,
  directory,
  event,
  FakeAdapter,
  FakeChannel,
  inspect,
  waitFor,
} from "./runtime-fixture.js";

class BusyAgy extends FakeAdapter {
  seen: string | undefined;

  override submit(input: {
    correlationId: string;
  }): Promise<{ turnId: string }> {
    this.seen = input.correlationId;
    return Promise.resolve({ turnId: "busy" });
  }

  override interrupt(): Promise<void> {
    if (!this.seen) throw new Error("Expected a running turn");
    this.events.push({
      kind: "turn-completed",
      sessionId: "thread",
      correlationId: this.seen,
      turnId: "busy",
      cursor: "interrupted",
      outcome: "interrupted",
    });
    this.wake?.();
    return Promise.resolve();
  }
}

function queueWhileParked(): void {
  const db = openStore(join(directory, ".thc", "store.db"));
  const updateId = event.updateId + 1;
  try {
    const entityId = db.getCursor("entity-id");
    if (!entityId) throw new Error("Expected the running entity");
    db.recordInbox({
      updateId,
      entityId,
      chatId: event.chatId,
      userId: event.userId,
      receivedAt: event.sentAt,
      payload: JSON.stringify({ ...event, updateId }),
    });
    db.queueInbox(
      { id: "waiting", entityId, source: "telegram", createdAt: event.sentAt },
      [updateId],
    );
  } finally {
    db.close();
  }
}

it("interrupts through the bridge, parks ACP and resumes queued work after attach", async () => {
  const original = new BusyAgy();
  const replacement = new FakeAdapter();
  const fake = new FakeChannel();
  fake.updates = [event];
  const controller = new AbortController();
  let opened = 0;
  const running = startBridge(
    directory,
    { ...config(), harness: "agy" },
    {
      channel: channel(fake),
      adapterFactory: () =>
        Promise.resolve(++opened === 1 ? original : replacement),
      tickIntervalMs: 20,
      signal: controller.signal,
    },
  );
  try {
    await waitFor(() => Boolean(original.seen));
    const attach = await requestAgyAttach(directory, true);
    await vi.waitFor(async () => {
      expect((await readAgyAttach(directory))?.phase).toBe("parked");
    });
    expect(original.closed).toBe(true);
    expect(opened).toBe(1);
    queueWhileParked();
    expect(inspect((db) => db.getTurn("waiting")?.status)).toBe("queued");
    await updateAgyAttach(directory, attach.id, "resume");
    await waitFor(
      () => inspect((db) => db.getTurn("waiting")?.status) === "completed",
    );
    expect(opened).toBe(2);
    expect(replacement.reconciled).toBe(1);
  } finally {
    controller.abort();
    await running;
  }
});
