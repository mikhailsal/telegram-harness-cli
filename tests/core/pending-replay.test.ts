import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { AnswerNotSentError } from "../../src/adapters/contract.ts";
import type { AdapterEvent, LiveRequest } from "../../src/adapters/contract.ts";
import type { RuntimeContext } from "../../src/core/context.ts";
import { declineRemovedUsers } from "../../src/core/pending-answer.ts";
import { PendingManager } from "../../src/core/pending.ts";
import { openStore } from "../../src/store/index.ts";

const at = "2026-10-31T00:00:00.000Z";
const asks = (approvalDetail: string): AdapterEvent => ({
  kind: "approval-requested",
  sessionId: "session",
  cursor: "approval/1",
  turnId: "remote",
  requestId: "1",
  approvalDetail,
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

async function openTestStore() {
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
  return { root, store };
}
type TestStore = Awaited<ReturnType<typeof openTestStore>>["store"];

function typed(store: TestStore, updateId: number, text: string) {
  const message = {
    kind: "message" as const,
    updateId,
    chatId: "chat",
    userId: "user",
    messageId: 11,
    sentAt: at,
    language: "en" as const,
    text,
    attachments: [],
  };
  store.recordInbox({
    updateId,
    entityId: "e",
    chatId: "chat",
    userId: "user",
    receivedAt: at,
    payload: JSON.stringify(message),
  });
  return message;
}

async function setup() {
  const { root, store } = await openTestStore();
  const remove = vi.fn().mockResolvedValue(undefined);
  const approve = vi.fn().mockResolvedValue(undefined);
  const liveRequest = vi.fn<(id: string) => LiveRequest | undefined>();
  const context = {
    store,
    entityId: "e",
    adapter: {
      capabilities: new Set(["approve"]),
      approve,
      liveRequest,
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
    config: { approval_timeout: null, allowlist: [1] },
    now: () => new Date(at),
    log: vi.fn(),
  } as unknown as RuntimeContext;
  const manager = new PendingManager(context);
  return {
    store,
    context,
    remove,
    approve,
    liveRequest,
    ask: (event: AdapterEvent, user = "user") =>
      manager.request(event, "turn", "chat", user, "en"),
    request: (text: string) =>
      manager.request(asks(text), "turn", "chat", "user", "en"),
    say: (updateId: number, text: string) =>
      manager.textAnswer(typed(store, updateId, text)),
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

it.each<[string, string | undefined, string, number]>([
  ["Save the report", "remote", "answered", 1],
  ["Save the report", undefined, "answered", 1],
  ["Save the report", "another-turn", "stale", 0],
  ["Save the report and use the network", "remote", "stale", 0],
  ["", "remote", "stale", 0],
])(
  "sends Allow only while Codex still asks for what the card shows (%s, turn %s)",
  async (current, turnId, status, sent) => {
    // protects=a tap that arrives before the repeated request is read grants nothing unseen; fails_when=Allow is sent without comparing the card's text and turn with the live request; no_claim=Decline, which grants nothing
    const f = await setup();
    try {
      await f.request("Save the report");
      const row = f.store.listRequests(["pending"])[0];
      if (!row) throw new Error("missing request");
      f.liveRequest.mockReturnValue({
        detail: current,
        ...(turnId ? { turnId } : {}),
      });
      await f.allow(row.id);
      expect(f.approve).toHaveBeenCalledTimes(sent);
      expect(f.store.getRequest(row.id)?.status).toBe(status);
      expect(f.remove).toHaveBeenCalledExactlyOnceWith(`request/${row.id}`);
      if (!current || sent || turnId !== "remote") return;
      await f.request(current);
      expect(f.store.listRequests(["pending"])).toHaveLength(1);
    } finally {
      await f.close();
    }
  },
);

const offline = new AnswerNotSentError("offline");
it.each([
  ["Save the report", 2, "answered", 0],
  ["Save something else", 1, "stale", 1],
])(
  "keeps a tap made while Codex is disconnected (repeated as %s)",
  async (repeated, sent, status, cards) => {
    // protects=a tap without a connection neither gets lost nor answers another request; fails_when=the repeated request finds an answered row and gets no answer; no_claim=a real reconnect
    const f = await setup();
    try {
      await f.request("Save the report");
      const row = f.store.listRequests(["pending"])[0];
      if (!row) throw new Error("missing request");
      f.approve.mockRejectedValueOnce(offline);
      await f.allow(row.id);
      expect(f.store.getRequest(row.id)?.status).toBe("answering");
      f.liveRequest.mockReturnValue({ turnId: "remote", detail: repeated });
      await f.request(repeated);
      expect(f.approve).toHaveBeenCalledTimes(sent);
      expect(f.approve).toHaveBeenLastCalledWith({
        requestId: "1",
        decision: { kind: "approval", approved: true },
      });
      expect(f.store.getRequest(row.id)?.status).toBe(status);
      expect(f.store.listRequests(["pending"])).toHaveLength(cards);
    } finally {
      await f.close();
    }
  },
);

it("does not repeat an answer that may have arrived", async () => {
  // protects=an unconfirmed answer is sent once; fails_when=every failed answer counts as unsent; no_claim=none beyond protects
  const f = await setup();
  try {
    await f.request("Save the report");
    const row = f.store.listRequests(["pending"])[0];
    if (!row) throw new Error("missing request");
    f.approve.mockRejectedValueOnce(new Error("no confirmation"));
    await f.allow(row.id);
    await f.request("Save the report");
    expect(f.approve).toHaveBeenCalledTimes(1);
  } finally {
    await f.close();
  }
});

it("sends the answers of a question again after a reconnect", async () => {
  // protects=a typed answer survives a lost connection; fails_when=the question is answered with an approval or with nothing; no_claim=a real reconnect
  const f = await setup();
  try {
    const question: AdapterEvent = {
      kind: "question-requested",
      sessionId: "session",
      cursor: "approval/2",
      turnId: "remote",
      requestId: "2",
      questions: [{ id: "q", question: "Which one?", isSecret: false }],
    };
    await f.ask(question);
    f.approve.mockRejectedValueOnce(offline);
    expect(await f.say(5, "the first")).toBe(true);
    await f.ask(question);
    expect(f.approve).toHaveBeenCalledTimes(2);
    expect(f.approve).toHaveBeenLastCalledWith({
      requestId: "2",
      decision: { kind: "answers", answers: { q: { answers: ["the first"] } } },
    });
    expect(f.store.listRequests(["answered"])).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it("declines the saved cards of users removed from the allowlist", async () => {
  // protects=a card is not sent again to a removed user and Codex still gets an answer; fails_when=the row stays open, or an allowed user's card is declined; no_claim=the start of the bridge, which calls this
  const f = await setup();
  try {
    await f.ask(asks("Save the report"), "2");
    await f.ask({ ...asks("Read the report"), requestId: "3" }, "1");
    f.store.setCursor("user-id", "2");
    f.store.setCursor("chat-id", "2");
    declineRemovedUsers(f.context);
    expect(f.store.getCursor("user-id")).toBe("1");
    expect(f.store.getCursor("chat-id")).toBe("1");
    const kept = f.store.listRequests(["pending"]);
    expect(kept).toHaveLength(1);
    expect(kept[0]?.payload).toContain("Read the report");
    await f.ask(asks("Save the report"), "2");
    expect(f.approve).toHaveBeenCalledExactlyOnceWith({
      requestId: "1",
      decision: { kind: "approval", approved: false },
    });
    expect(f.store.listRequests(["expired"])).toHaveLength(1);
  } finally {
    await f.close();
  }
});
