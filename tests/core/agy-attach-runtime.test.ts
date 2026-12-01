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
  interrupted = false;

  override submit(input: {
    correlationId: string;
  }): Promise<{ turnId: string }> {
    this.seen = input.correlationId;
    return Promise.resolve({ turnId: "busy" });
  }

  override interrupt(): Promise<void> {
    if (!this.seen) throw new Error("Expected a running turn");
    this.interrupted = true;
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

function queueStop(): void {
  const db = openStore(join(directory, ".thc", "store.db"));
  const updateId = event.updateId + 2;
  try {
    const entityId = db.getCursor("entity-id");
    if (!entityId) throw new Error("Expected the running entity");
    const stop = {
      kind: "command" as const,
      command: "stop" as const,
      arguments: "",
      updateId,
      messageId: event.messageId + 2,
      chatId: event.chatId,
      userId: event.userId,
      sentAt: event.sentAt,
      language: event.language,
    };
    db.recordInbox({
      updateId,
      entityId,
      chatId: event.chatId,
      userId: event.userId,
      receivedAt: event.sentAt,
      payload: JSON.stringify(stop),
    });
  } finally {
    db.close();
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

it("does not acknowledge attach parking while an ACP factory is still opening", async () => {
  const opening = new FakeAdapter();
  const fake = new FakeChannel();
  const controller = new AbortController();
  let release: ((adapter: FakeAdapter) => void) | undefined;
  const pending = new Promise<FakeAdapter>((resolve) => {
    release = resolve;
  });
  const running = startBridge(
    directory,
    { ...config(), harness: "agy" },
    {
      channel: channel(fake),
      adapterFactory: () => pending,
      tickIntervalMs: 10,
      signal: controller.signal,
    },
  );
  try {
    await requestAgyAttach(directory, false);
    await vi.waitFor(async () => {
      expect((await readAgyAttach(directory))?.phase).toBe("requested");
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect((await readAgyAttach(directory))?.phase).toBe("requested");
    expect(opening.closed).toBe(false);

    release?.(opening);
    await vi.waitFor(async () => {
      expect((await readAgyAttach(directory))?.phase).toBe("parked");
    });
    // protects=an attach acknowledgement waits for a concurrent opener and closes it first; fails_when=ACP can finish connecting beside an attached TUI; no_claim=a real ACP subprocess
    expect(opening.closed).toBe(true);
  } finally {
    release?.(opening);
    controller.abort();
    await running;
  }
});

it("keeps Telegram stop available while an ordinary attach waits for active work", async () => {
  const original = new BusyAgy();
  const fake = new FakeChannel();
  fake.updates = [event];
  const controller = new AbortController();
  const running = startBridge(
    directory,
    { ...config(), harness: "agy" },
    {
      channel: channel(fake),
      adapterFactory: () => Promise.resolve(original),
      tickIntervalMs: 10,
      signal: controller.signal,
    },
  );
  try {
    await waitFor(() => Boolean(original.seen));
    await requestAgyAttach(directory, false);
    await vi.waitFor(async () => {
      expect((await readAgyAttach(directory))?.phase).toBe("requested");
    });
    queueStop();
    await waitFor(() => original.interrupted);
    // protects=an ordinary waiting attach pauses new work but does not suppress an active Telegram stop; fails_when=the active ACP turn cannot be interrupted until attach timeout; no_claim=Telegram network delivery
    await vi.waitFor(async () => {
      expect((await readAgyAttach(directory))?.phase).toBe("parked");
    });
  } finally {
    controller.abort();
    await running;
  }
});
