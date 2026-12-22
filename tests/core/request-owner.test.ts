import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { AdapterEvent } from "../../src/adapters/contract.ts";
import type { RuntimeContext } from "../../src/core/context.ts";
import { withOwner } from "../../src/core/request-owner.ts";
import { openStore } from "../../src/store/index.ts";

const event: AdapterEvent = {
  kind: "approval-requested",
  sessionId: "session",
  cursor: "approval/1",
  requestId: "1",
  approvalDetail: "Allow the tool?",
};
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "thc-request-owner-"));
  const store = openStore(join(root, "db"));
  const createdAt = "2026-10-31T00:00:00.000Z";
  store.putEntity({ id: "e", directory: root, botId: "bot", createdAt });
  const approve = vi.fn().mockResolvedValue(undefined);
  const log = vi.fn();
  const context = {
    store,
    entityId: "e",
    adapter: { approve },
    log,
  } as unknown as RuntimeContext;
  return {
    store,
    context,
    approve,
    log,
    turn(id: string, externalTurnId?: string) {
      store.createTurn({ id, entityId: "e", source: "telegram", createdAt });
      store.transitionTurn(id, "queued", "submitting");
      if (externalTurnId)
        store.transitionTurn(id, "submitting", "active", { externalTurnId });
    },
    async close() {
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}
type Fixture = Awaited<ReturnType<typeof setup>>;

it("binds a request without a turn ID to the only running turn", async () => {
  // protects=messages sent into a running turn do not hide its owner; fails_when=a follow-up row counts as a second turn and the request is declined; no_claim=none beyond protects
  const f = await setup();
  try {
    f.turn("a", "remote");
    f.turn("b", "remote");
    f.turn("c");
    f.store.setCursor("followup-of/c", "a");
    expect(await withOwner(f.context, event)).toEqual({
      ...event,
      turnId: "remote",
    });
    expect(f.approve).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it.each<[string, (f: Fixture) => void]>([
  ["no turn runs", () => undefined],
  [
    "two turns run",
    (f) => {
      f.turn("a", "one");
      f.turn("b", "two");
    },
  ],
  [
    "a turn has no ID yet",
    (f) => {
      f.turn("a", "one");
      f.turn("b");
    },
  ],
])("declines a request without a turn ID when %s", async (_case, prepare) => {
  // protects=a request never reaches another person's chat and never waits without an answer; fails_when=the first running turn gets the card, or the request is dropped in silence; no_claim=what Codex does after the decline
  const f = await setup();
  try {
    prepare(f);
    f.approve.mockRejectedValueOnce(new Error("offline"));
    expect(await withOwner(f.context, event)).toBeUndefined();
    expect(f.approve).toHaveBeenCalledExactlyOnceWith({
      requestId: "1",
      decision: { kind: "approval", approved: false },
    });
    expect(f.log).toHaveBeenCalledWith("approval_without_owner", {
      code: "declined",
    });
    expect(f.log).toHaveBeenCalledWith("approval_answer_uncertain", {
      code: "unconfirmed",
    });
  } finally {
    await f.close();
  }
});

it("leaves a request that names its turn alone", async () => {
  // protects=the owner check applies only to requests without a turn ID; fails_when=a named turn is replaced or declined; no_claim=none beyond protects
  const f = await setup();
  try {
    const named = { ...event, turnId: "other" };
    expect(await withOwner(f.context, named)).toBe(named);
    expect(f.approve).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});
