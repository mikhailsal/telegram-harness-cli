import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { AdapterEvent } from "../../src/adapters/contract.ts";
import type { RuntimeContext } from "../../src/core/context.ts";
import { PendingManager } from "../../src/core/pending.ts";
import { openStore } from "../../src/store/index.ts";

const at = "2026-10-31T00:00:00.000Z";
const asks = (approvalDetail?: string): AdapterEvent => ({
  kind: "approval-requested",
  sessionId: "session",
  cursor: "approval/1",
  turnId: "remote",
  requestId: "1",
  ...(approvalDetail === undefined ? {} : { approvalDetail }),
});
const tap = (id: string) => ({
  kind: "decision" as const,
  updateId: 1,
  chatId: "chat",
  userId: "user",
  messageId: 10,
  sentAt: at,
  language: "en" as const,
  callbackId: "callback",
  data: `p:${id}:a`,
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "thc-pending-replay-"));
  const store = openStore(join(root, "db"));
  store.putEntity({ id: "e", directory: root, botId: "bot", createdAt: at });
  store.createTurn({
    id: "turn",
    entityId: "e",
    source: "telegram",
    createdAt: at,
  });
  store.transitionTurn("turn", "queued", "active", {
    externalTurnId: "remote",
  });
  const remove = vi.fn().mockResolvedValue(undefined);
  const approve = vi.fn().mockResolvedValue(undefined);
  const requestDetail = vi.fn<(id: string) => string | undefined>();
  const manager = new PendingManager({
    store,
    adapter: {
      capabilities: new Set(["approve"]),
      approve,
      requestDetail,
    },
    channel: { answerCallback: vi.fn().mockResolvedValue(undefined) },
    transient: {
      create: vi.fn((intent: Parameters<typeof store.putTransient>[0]) => {
        store.putTransient(intent);
        store.setTransientMessage(intent.id, 10, at);
        return Promise.resolve(10);
      }),
      remove,
    },
    config: { approval_timeout: null },
    now: () => new Date(at),
    log: vi.fn(),
  } as unknown as RuntimeContext);
  return {
    store,
    remove,
    approve,
    requestDetail,
    request: (text?: string) =>
      manager.request(asks(text), "turn", "chat", "user", "en"),
    allow: (id: string) => manager.decision(tap(id)),
    async close() {
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

it("replaces a saved card when its request ID now asks for something else", async () => {
  // protects=Allow never grants what its card did not show; fails_when=a card saved by an older bridge, or by another request with the same ID, stays the way to answer; no_claim=questions, whose card text is not compared
  const f = await setup();
  try {
    await f.request("Save the report");
    const old = f.store.listRequests(["pending"])[0];
    if (!old) throw new Error("missing request");
    const full = 'Save the report\n{"network":{"enabled":true}}';
    await f.request(full);
    await f.request(full);
    expect(f.store.getRequest(old.id)?.status).toBe("stale");
    expect(f.remove).toHaveBeenCalledExactlyOnceWith(`request/${old.id}`);
    const pending = f.store.listRequests(["pending"]);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.payload).toContain("network");
    // The first text again: its old row must not leave the second card open.
    await f.request("Save the report");
    const latest = f.store.listRequests(["pending"]);
    expect(latest).toHaveLength(1);
    expect(latest[0]?.payload).not.toContain("network");
    // A request without a text is a different request too.
    await f.request();
    expect(f.store.listRequests(["pending"])[0]?.id).not.toBe(latest[0]?.id);
  } finally {
    await f.close();
  }
});

it("keeps a request whose answer is already on the way", async () => {
  // protects=an answered request is not asked again while Codex confirms it; fails_when=a changed card text opens a second card for it; no_claim=none beyond protects
  const f = await setup();
  try {
    await f.request("first text");
    const row = f.store.listRequests(["pending"])[0];
    if (!row) throw new Error("missing request");
    f.store.answerRequest(row.id, "accept");
    await f.request("second text");
    expect(f.store.listRequests(["pending"])).toHaveLength(0);
    expect(f.store.getRequest(row.id)?.status).toBe("answering");
  } finally {
    await f.close();
  }
});

it.each([
  ["Save the report", "answered", 1],
  ["Save the report and use the network", "stale", 0],
  ["", "stale", 0],
])(
  "sends Allow only while Codex still asks for what the card shows (%s)",
  async (current, status, sent) => {
    // protects=a tap that arrives before the repeated request is read grants nothing unseen; fails_when=Allow is sent without comparing the card with the live request; no_claim=Decline, which grants nothing
    const f = await setup();
    try {
      await f.request("Save the report");
      const row = f.store.listRequests(["pending"])[0];
      if (!row) throw new Error("missing request");
      f.requestDetail.mockReturnValue(current);
      await f.allow(row.id);
      expect(f.approve).toHaveBeenCalledTimes(sent);
      expect(f.store.getRequest(row.id)?.status).toBe(status);
      expect(f.remove).toHaveBeenCalledExactlyOnceWith(`request/${row.id}`);
      if (sent) return;
      await f.request(current || undefined);
      expect(f.store.listRequests(["pending"])).toHaveLength(1);
    } finally {
      await f.close();
    }
  },
);
