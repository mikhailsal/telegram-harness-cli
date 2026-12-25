import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  InputNotSentError,
  SteerRejectedError,
} from "../../src/adapters/contract.js";
import type { AdapterEvent } from "../../src/adapters/contract.js";
import { parseConfig } from "../../src/core/config.js";
import type { ChannelEvent } from "../../src/channels/index.js";
import type { RuntimeContext } from "../../src/core/context.js";
import { Delivery } from "../../src/core/delivery.js";
import { TurnEngine } from "../../src/core/engine.js";
import { openStore, type Store } from "../../src/store/index.js";

const now = () => new Date("2026-11-02T12:00:00Z");
function seed(store: Store, directory: string): void {
  store.putEntity({
    id: "e",
    directory,
    botId: "bot",
    createdAt: now().toISOString(),
  });
  store.putSession({
    id: "s",
    entityId: "e",
    harness: "codex",
    externalId: "thread",
    startedAt: now().toISOString(),
    endedAt: null,
  });
  store.setCursor("chat-id", "1");
}
function makeContext(
  directory: string,
  store: Store,
  delivered: string[],
  adapter: object,
  log: RuntimeContext["log"],
): RuntimeContext {
  return {
    directory,
    store,
    entityId: "e",
    sessionId: "s",
    adapterReady: true,
    now,
    config: parseConfig({
      token: { env: "TOKEN" },
      allowlist: [1],
      sandbox: "read-only",
      status: "off",
    }),
    adapter,
    persistAdapter: () => undefined,
    log,
    channel: {
      deliverChunk: (_chat: string, chunk: { plain: string }) => {
        delivered.push(chunk.plain);
        return Promise.resolve({
          messageIds: [100 + delivered.length],
          visibleText: chunk.plain,
        });
      },
    },
    transient: {
      send: vi.fn().mockResolvedValue(1),
      removeKind: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      sweep: vi.fn().mockResolvedValue(undefined),
    },
  } as unknown as RuntimeContext;
}
function message(text: string): ChannelEvent {
  return {
    kind: "message",
    updateId: 1,
    messageId: 1,
    chatId: "1",
    userId: "1",
    sentAt: now().toISOString(),
    language: "en",
    text,
    attachments: [],
  };
}
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "thc-compact-core-"));
  const path = join(directory, "db");
  let store = openStore(path);
  const delivered: string[] = [];
  seed(store, directory);
  const steer = vi.fn().mockResolvedValue(undefined);
  const submit = vi.fn().mockResolvedValue({ turnId: "next" });
  const adapter = { capabilities: new Set(["submit"]), steer, submit };
  const log = vi.fn();
  const context = () => makeContext(directory, store, delivered, adapter, log);
  let engine = new TurnEngine(context(), new Delivery(context()));
  const event = (
    kind: AdapterEvent["kind"],
    extra: Partial<AdapterEvent> = {},
  ) =>
    engine.event({
      kind,
      sessionId: "thread",
      turnId: "external",
      cursor: `${kind}/${extra.text ?? ""}`,
      ...extra,
    });
  return {
    get store() {
      return store;
    },
    delivered,
    event,
    steer,
    submit,
    log,
    say: (text: string) => {
      adapter.capabilities.add("steer");
      store.setCursor("followup-mode", "steer");
      return engine.accept([message(text)], 2);
    },
    reconnect: () => engine.recover([]),
    restart: async () => {
      await engine.close();
      store.close();
      store = openStore(path);
      const ctx = context();
      engine = new TurnEngine(ctx, new Delivery(ctx));
    },
    close: async () => {
      await engine.close();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
async function startCompact(f: ReturnType<typeof fixture>): Promise<void> {
  await f.event("turn-started");
  await f.event("progress", { progress: { kind: "compacting" } });
}
it("silently completes standalone compact while retaining the classification across restart", async () => {
  const f = fixture();
  try {
    await startCompact(f);
    await f.restart();
    await f.event("turn-completed", { outcome: "completed" });
    expect(f.delivered).toEqual([]);
    expect(f.store.listTurns(["completed"])).toHaveLength(1);
    expect(f.store.listOutbox(["pending", "sent", "failed"])).toEqual([]);
  } finally {
    await f.close();
  }
});
it("reports failed standalone compaction", async () => {
  const f = fixture();
  try {
    await startCompact(f);
    await f.event("turn-completed", { outcome: "failed" });
    expect(f.delivered).toEqual([expect.stringContaining("compaction failed")]);
  } finally {
    await f.close();
  }
});
it("shows why Codex could not compact", async () => {
  const f = fixture();
  try {
    await startCompact(f);
    await f.event("turn-completed", {
      outcome: "failed",
      failure: "Selected model is at capacity.",
    });
    expect(f.delivered).toEqual([
      "⚠️ Context compaction failed. Codex error:\n\nSelected model is at capacity.",
    ]);
  } finally {
    await f.close();
  }
});
it("keeps a real terminal task answer even if the turn compacts", async () => {
  const f = fixture();
  try {
    await f.event("turn-started");
    await f.event("progress", { progress: { kind: "compacting" } });
    await f.event("input", { text: "real terminal task" });
    await f.event("output", { text: "terminal answer" });
    await f.event("turn-completed", { outcome: "completed" });
    expect(f.delivered.join(" ")).toContain("terminal answer");
  } finally {
    await f.close();
  }
});
it("keeps output from a terminal turn even if no input event was observed", async () => {
  const f = fixture();
  try {
    await startCompact(f);
    await f.event("output", { text: "visible terminal output" });
    await f.event("turn-completed", { outcome: "completed" });
    expect(f.delivered.join(" ")).toContain("visible terminal output");
  } finally {
    await f.close();
  }
});
it("fails open when the beginning of a terminal turn was not observed", async () => {
  const f = fixture();
  try {
    f.store.createTurn({
      id: "prior",
      entityId: "e",
      source: "terminal",
      createdAt: "2026-11-02T12:00:00Z",
    });
    f.store.transitionTurn("prior", "queued", "active", {
      sessionId: "s",
      externalTurnId: "external",
    });
    await f.event("progress", { progress: { kind: "compacting" } });
    await f.event("turn-completed", { outcome: "completed" });
    expect(f.delivered).toHaveLength(1);
  } finally {
    await f.close();
  }
});
it("keeps a Telegram task answer when it auto-compacts", async () => {
  const f = fixture();
  try {
    f.store.createTurn({
      id: "tg",
      entityId: "e",
      source: "telegram",
      createdAt: "2026-11-02T12:00:00Z",
    });
    f.store.transitionTurn("tg", "queued", "active", {
      sessionId: "s",
      externalTurnId: "external",
    });
    await f.event("progress", { progress: { kind: "compacting" } });
    await f.event("output", { text: "telegram answer" });
    await f.event("turn-completed", { outcome: "completed" });
    expect(f.delivered).toEqual(["telegram answer"]);
  } finally {
    await f.close();
  }
});

it("delivers a message sent during /compact once, after the compaction", async () => {
  const f = fixture();
  f.steer.mockRejectedValue(new SteerRejectedError());
  try {
    await startCompact(f);
    await f.say("follow up");
    await f.event("progress", {
      cursor: "again",
      progress: { kind: "compacting" },
    });
    expect(f.steer).toHaveBeenCalledTimes(1);
    expect(f.submit).not.toHaveBeenCalled();
    expect(f.store.listTurns(["queued"])).toHaveLength(1);
    await f.event("turn-completed", { outcome: "completed" });
    expect(f.steer).toHaveBeenCalledTimes(1);
    expect(f.submit).toHaveBeenCalledTimes(1);
    expect(f.submit.mock.calls[0]?.[0]).toMatchObject({
      text: expect.stringContaining("follow up") as string,
    });
    expect(f.delivered).toEqual([]);
  } finally {
    await f.close();
  }
});
it("holds a message until the accepted compaction has started and ended", async () => {
  const f = fixture();
  f.steer.mockRejectedValue(new SteerRejectedError());
  try {
    f.store.setCursor("compact-expected", String(now().getTime() + 30_000));
    await f.say("follow up");
    expect(f.submit).not.toHaveBeenCalled();
    await startCompact(f);
    expect(f.submit).not.toHaveBeenCalled();
    await f.event("turn-completed", { outcome: "completed" });
    expect(f.submit).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
});
it("sends a reaction added during /compact only once", async () => {
  const f = fixture();
  f.steer.mockRejectedValue(new SteerRejectedError());
  try {
    f.store.setCursor("next-reaction", "Reacted first");
    await startCompact(f);
    await f.say("follow up");
    f.store.setCursor("next-reaction", "Reacted first\nReacted second");
    await f.event("turn-completed", { outcome: "completed" });
    expect(f.submit.mock.calls[0]?.[0]).toMatchObject({
      text: expect.stringContaining("Reacted second") as string,
    });
    expect(f.store.getCursor("next-reaction")).toBe("");
  } finally {
    await f.close();
  }
});
it("keeps a message that a lost connection stopped before it left", async () => {
  const f = fixture();
  f.steer.mockRejectedValue(new SteerRejectedError());
  f.submit.mockRejectedValueOnce(new InputNotSentError());
  try {
    await startCompact(f);
    await f.say("follow up");
    await f.event("turn-completed", { outcome: "completed" });
    expect(f.submit).toHaveBeenCalledTimes(1);
    expect(f.store.listTurns(["queued"])).toHaveLength(1);
    expect(f.store.listTurns(["uncertain"])).toHaveLength(0);
    await f.reconnect();
    expect(f.submit).toHaveBeenCalledTimes(2);
    expect(f.submit.mock.calls[1]).toEqual(f.submit.mock.calls[0]);
    expect(f.store.listTurns(["active"])).toHaveLength(1);
    expect(f.delivered).toEqual([]);
  } finally {
    await f.close();
  }
});
it("steers an unsent message into the same task after the reconnect", async () => {
  const f = fixture();
  f.steer.mockRejectedValueOnce(new InputNotSentError());
  try {
    await f.event("turn-started");
    await f.event("input", { text: "task" });
    await f.say("follow up");
    expect(f.store.listTurns(["queued"])).toHaveLength(1);
    await f.reconnect();
    expect(f.steer).toHaveBeenCalledTimes(2);
    expect(f.steer.mock.calls[1]?.[1]).toBe("external");
    expect(f.submit).not.toHaveBeenCalled();
    expect(f.store.listTurns(["queued"])).toHaveLength(0);
  } finally {
    await f.close();
  }
});
it("steers at once into a task that compacts on its own", async () => {
  const f = fixture();
  try {
    await f.event("turn-started");
    await f.event("input", { text: "task" });
    await f.event("progress", { progress: { kind: "compacting" } });
    await f.say("follow up");
    expect(f.steer).toHaveBeenCalledTimes(1);
    expect(f.steer.mock.calls[0]?.[1]).toBe("external");
    expect(f.submit).not.toHaveBeenCalled();
    expect(f.store.listTurns(["queued"])).toHaveLength(0);
  } finally {
    await f.close();
  }
});
it.each([
  [Object.assign(new Error("private text"), { code: -32603 }), -32603],
  [new Error("private text"), "unconfirmed"],
])("logs the code of an unclear steer failure: %s", async (error, code) => {
  const f = fixture();
  f.steer.mockRejectedValue(error);
  try {
    await startCompact(f);
    await f.say("follow up");
    expect(f.log).toHaveBeenCalledWith("steer_uncertain", { code });
    expect(f.store.listTurns(["uncertain"])).toHaveLength(1);
  } finally {
    await f.close();
  }
});
