import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { AdapterEvent } from "../../src/adapters/contract.ts";
import type { RuntimeContext } from "../../src/core/context.ts";
import { PendingManager } from "../../src/core/pending.ts";
import { openStore } from "../../src/store/index.ts";

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "thc-pending-replay-"));
  const store = openStore(join(root, "db"));
  const now = new Date("2026-10-31T00:00:00Z");
  const createdAt = now.toISOString();
  store.putEntity({ id: "e", directory: root, botId: "bot", createdAt });
  store.createTurn({
    id: "turn",
    entityId: "e",
    source: "telegram",
    createdAt,
  });
  store.transitionTurn("turn", "queued", "active", {
    externalTurnId: "remote",
  });
  const remove = vi.fn().mockResolvedValue(undefined);
  const manager = new PendingManager({
    store,
    adapter: { capabilities: new Set(["approve"]) },
    transient: { create: vi.fn().mockResolvedValue(1), remove },
    config: { approval_timeout: null },
    now: () => now,
    log: vi.fn(),
  } as unknown as RuntimeContext);
  const request = (approvalDetail: string) => {
    const event: AdapterEvent = {
      kind: "approval-requested",
      sessionId: "session",
      cursor: "approval/1",
      turnId: "remote",
      requestId: "1",
      approvalDetail,
    };
    return manager.request(event, "turn", "chat", "user", "en");
  };
  return {
    store,
    remove,
    request,
    async close() {
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

it("replaces a saved card when its request ID now asks for something else", async () => {
  // protects=Allow never grants what its card did not show; fails_when=a card saved by an older bridge, or by another request with the same ID, stays the way to answer; no_claim=a tap that arrives before Codex repeats the request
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
