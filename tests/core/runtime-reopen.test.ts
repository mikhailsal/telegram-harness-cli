import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  SessionEndedError,
  type AdapterEvent,
} from "../../src/adapters/contract.js";
import { startBridge } from "../../src/core/runtime.js";
import { CodexModeBusyError } from "../../src/harnesses/codex-mode.js";
import { openStore, type Store } from "../../src/store/index.js";
import {
  at,
  channel,
  config,
  directory,
  event,
  FakeAdapter,
  FakeChannel,
  inspect,
  waitFor,
} from "./runtime-fixture.js";

/** A saved session with one running turn, and a stop the owner asked for. */
function seed(extra: (db: Store) => void = () => undefined): void {
  const db = openStore(join(directory, ".thc", "store.db"));
  db.putEntity({ id: "e", directory, botId: "123456", createdAt: at });
  db.setCursor("entity-id", "e");
  db.activateSession(
    {
      id: "s",
      entityId: "e",
      harness: "codex-protocol",
      externalId: "thread",
      startedAt: at,
      endedAt: null,
    },
    JSON.stringify({ kind: "protocol", sessionId: "thread" }),
  );
  db.createTurn({
    id: "active",
    entityId: "e",
    source: "telegram",
    createdAt: at,
  });
  db.transitionTurn("active", "queued", "active", {
    sessionId: "s",
    externalTurnId: "old-active",
  });
  extra(db);
  db.close();
}
function run(adapter: FakeAdapter, fresh = new FakeAdapter()) {
  const fake = new FakeChannel();
  const controller = new AbortController();
  const logs: [string, unknown][] = [];
  const running = startBridge(directory, config(), {
    channel: channel(fake),
    adapterFactory: () => Promise.resolve(adapter),
    freshAdapterFactory: () => Promise.resolve(fresh),
    signal: controller.signal,
    tickIntervalMs: 20,
    log: (name, fields) => {
      logs.push([name, fields]);
    },
  });
  const stop = async () => {
    controller.abort();
    await running;
  };
  return { fake, logs, stop };
}
const status = () => inspect((db) => db.getTurn("active")?.status);

class Reopened extends FakeAdapter {
  override readonly interrupt = vi.fn(() => Promise.resolve());
  replay: AdapterEvent[] = [];
  reopen = vi.fn(() => Promise.resolve(true));
  override reconcile(): Promise<AdapterEvent[]> {
    return Promise.resolve(this.replay);
  }
}
it("reports the turns an ended agent process was running and keeps the session", async () => {
  seed((db) => {
    db.setCursor("stop-pending", "1");
  });
  const adapter = new Reopened();
  const { fake, stop } = run(adapter);
  try {
    await waitFor(() => fake.deliveries.length > 0);
    expect(status()).toBe("interrupted");
    expect(adapter.interrupt).not.toHaveBeenCalled();
    expect(inspect((db) => db.getSession("s")?.endedAt)).toBeNull();
    await waitFor(
      () => inspect((db) => db.getCursor("adapter-reopened")) === "",
    );
  } finally {
    await stop();
  }
});
it("keeps an answer that was finished before the agent process ended", async () => {
  seed();
  const adapter = new Reopened();
  adapter.replay = [
    {
      kind: "turn-completed",
      sessionId: "thread",
      turnId: "old-active",
      correlationId: "active",
      cursor: "10",
      text: "finished answer",
    },
  ];
  const { fake, stop } = run(adapter);
  try {
    await waitFor(() => fake.deliveries.length > 0);
    expect(status()).toBe("completed");
    expect(fake.deliveries.join()).toContain("finished answer");
  } finally {
    await stop();
  }
});
it("ends a terminal turn that only the replay reveals", async () => {
  seed((db) => {
    db.transitionTurn("active", "active", "completed", {});
  });
  const adapter = new Reopened();
  adapter.replay = [
    {
      kind: "turn-started",
      sessionId: "thread",
      turnId: "typed-in-terminal",
      cursor: "10",
    },
  ];
  const { stop } = run(adapter);
  const typed = () =>
    inspect(
      (db) =>
        db
          .listTurns(["active", "interrupted"])
          .find((turn) => turn.externalTurnId === "typed-in-terminal")?.status,
    );
  try {
    await waitFor(() => typed() === "interrupted");
  } finally {
    await stop();
  }
});
it("keeps a message that arrives while the agent process starts", async () => {
  seed((db) => {
    db.transitionTurn("active", "active", "completed", {});
    db.putTransient({
      id: "card",
      kind: "command",
      chatId: "7",
      createdAt: at,
      expiresAt: null,
    });
    db.setTransientMessage("card", 40, at);
  });
  const adapter = new Reopened();
  const started = Promise.withResolvers<boolean>();
  adapter.reopen.mockReturnValue(started.promise);
  const { fake, stop } = run(adapter);
  const removed = Promise.withResolvers<undefined>();
  const remove = vi
    .spyOn(fake, "delete")
    .mockImplementation(() => removed.promise);
  fake.updates.push(event);
  try {
    // Telegram has not answered yet when the agent becomes ready.
    await waitFor(() => remove.mock.calls.length > 0);
    started.resolve(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    removed.resolve(undefined);
    await waitFor(() => fake.deliveries.length > 0);
    expect(fake.deliveries).toEqual(["visible answer"]);
    expect(inspect((db) => db.listTurns(["interrupted"]))).toEqual([]);
  } finally {
    removed.resolve(undefined);
    await stop();
  }
});
it("still closes the lost turns when the first reconnection fails after the restart", async () => {
  seed();
  const adapter = new Reopened();
  adapter.reopen.mockResolvedValueOnce(true).mockResolvedValue(false);
  const reconcile = vi
    .spyOn(adapter, "reconcile")
    .mockRejectedValueOnce(new Error("rollout is busy"));
  const { logs, stop } = run(adapter);
  try {
    await waitFor(() => status() === "interrupted");
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(logs).toContainEqual(["adapter.disconnected", { reason: "Error" }]);
  } finally {
    await stop();
  }
});
it("replaces a session that has ended together with its recent turn", async () => {
  seed();
  const adapter = new Reopened();
  adapter.reopen.mockRejectedValue(new SessionEndedError("mode has changed"));
  const fresh = new FakeAdapter("next");
  const { stop } = run(adapter, fresh);
  try {
    await waitFor(() => fresh.sessions === 1 && status() === "interrupted");
    await waitFor(() => inspect((db) => db.getSession("s")?.endedAt) !== null);
  } finally {
    await stop();
  }
});
it("delivers an answer of the ended session that the bridge had not seen", async () => {
  seed();
  const adapter = new Reopened();
  adapter.reopen.mockRejectedValue(
    new SessionEndedError("mode has changed", [
      {
        kind: "turn-completed",
        sessionId: "thread",
        turnId: "old-active",
        cursor: "20",
        text: "late answer",
      },
    ]),
  );
  const fresh = new FakeAdapter("next");
  const { fake, stop } = run(adapter, fresh);
  try {
    await waitFor(() => fresh.sessions === 1 && fake.deliveries.length > 0);
    expect(fake.deliveries).toEqual(["late answer"]);
    expect(status()).toBe("completed");
  } finally {
    await stop();
  }
});
it("tells the owner which mode an unfinished task needs", async () => {
  seed();
  const adapter = new Reopened();
  // An earlier notice about the connection must not hide this one.
  adapter.reopen
    .mockRejectedValueOnce(new Error("authentication required"))
    .mockRejectedValue(new CodexModeBusyError("protocol"));
  const { fake, stop } = run(adapter);
  try {
    await waitFor(() =>
      fake.notices.some((text) =>
        text.includes('codex.adapter back to "protocol"'),
      ),
    );
    expect(fake.notices.length).toBeGreaterThan(1);
    expect(status()).toBe("active");
  } finally {
    await stop();
  }
});
it("does not take a turn sent after the replay for a lost one", async () => {
  seed((db) => {
    db.transitionTurn("active", "active", "completed", {});
  });
  const adapter = new Reopened();
  const marker = () => inspect((db) => db.getCursor("adapter-reopened"));
  const seen: unknown[] = [];
  const submit = adapter.submit.bind(adapter);
  vi.spyOn(adapter, "submit").mockImplementation((input) => {
    seen.push(marker());
    return submit(input);
  });
  const started = Promise.withResolvers<boolean>();
  adapter.reopen.mockReturnValue(started.promise);
  const { fake, stop } = run(adapter);
  fake.updates.push(event);
  try {
    await waitFor(
      () => (inspect((db) => db.listTurns(["queued"]).length) ?? 0) > 0,
    );
    started.resolve(true);
    await waitFor(() => fake.deliveries.length > 0);
    expect(seen).toEqual([""]);
  } finally {
    started.resolve(true);
    await stop();
  }
});
