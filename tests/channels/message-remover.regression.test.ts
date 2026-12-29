import { afterEach, expect, it, vi } from "vitest";
import {
  TelegramChannel,
  TransientManager,
  transientIntent,
} from "../../src/channels/index.js";
import { openStore } from "../../src/store/index.js";

// Issue 89: a message whose deletion failed stayed in the chat for good.
const START = Date.parse("2026-01-01T00:00:00Z");
const HOUR = 60 * 60 * 1000;
type Answer = (signal?: AbortSignal | null) => Promise<Response>;

const deleted: Answer = () =>
  Promise.resolve(Response.json({ ok: true, result: true }));
const offline: Answer = () => Promise.reject(new TypeError("fetch failed"));
function rejected(code: number, retryAfter?: number): Answer {
  return () =>
    Promise.resolve(
      Response.json({
        ok: false,
        error_code: code,
        description: "rejected",
        ...(retryAfter ? { parameters: { retry_after: retryAfter } } : {}),
      }),
    );
}

const stores: ReturnType<typeof openStore>[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function setup() {
  const store = openStore(":memory:");
  stores.push(store);
  const calls: string[] = [];
  const messageIds: unknown[] = [];
  const telegram = { answer: offline };
  let time = START;
  const now = (): Date => new Date(time);
  // Each call stands for a start of the bridge on the same store.
  const start = (signal?: AbortSignal): TransientManager =>
    new TransientManager(
      new TelegramChannel({
        token: "123:abc",
        allowedUserIds: [1],
        ...(signal ? { signal } : {}),
        fetch: (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          calls.push(url.split("/").at(-1) ?? "");
          const body = JSON.parse(init?.body as string) as {
            message_id: unknown;
          };
          messageIds.push(body.message_id);
          return telegram.answer(init?.signal);
        },
      }),
      store,
      now,
    );
  const sweepAt = async (
    manager: TransientManager,
    ms: number,
  ): Promise<number> => {
    time = START + ms;
    const before = calls.length;
    await manager.sweep(now());
    return calls.length - before;
  };
  const card = transientIntent("request/a", "approval", "1", now());
  return { store, calls, messageIds, telegram, start, sweepAt, card };
}

it("deletes the message after a restart when the network was down", async () => {
  const f = setup();
  const first = f.start();
  first.registerExisting(f.card, 7);
  await first.remove(f.card.id);
  expect(f.calls).toEqual(["deleteMessage"]);
  expect(f.store.listTransients()).toMatchObject([
    { id: "undeleted/1/7", kind: "undeleted", messageId: 7 },
  ]);
  f.telegram.answer = deleted;
  const restarted = f.start();
  expect(await f.sweepAt(restarted, 4999)).toBe(0);
  expect(await f.sweepAt(restarted, 5000)).toBe(1);
  expect(f.calls).toEqual(["deleteMessage", "deleteMessage"]);
  expect(f.store.listTransients()).toEqual([]);
});

it("retries an expired message no earlier than Telegram allows", async () => {
  const f = setup();
  const manager = f.start();
  manager.registerExisting(
    { ...f.card, expiresAt: new Date(START + 1000).toISOString() },
    7,
  );
  f.telegram.answer = rejected(429, 60);
  expect(await f.sweepAt(manager, 1000)).toBe(1);
  f.telegram.answer = deleted;
  expect(await f.sweepAt(manager, 60_999)).toBe(0);
  expect(await f.sweepAt(manager, 61_000)).toBe(1);
  expect(f.store.listTransients()).toEqual([]);
});

it("deletes the message after a stop that cut the request off", async () => {
  const f = setup();
  const stop = new AbortController();
  f.telegram.answer = (signal) =>
    new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => {
        reject(new DOMException("aborted", "AbortError"));
      });
      stop.abort();
    });
  const stopping = f.start(stop.signal);
  stopping.registerExisting(f.card, 7);
  await stopping.remove(f.card.id);
  f.telegram.answer = deleted;
  expect(await f.sweepAt(f.start(), 5000)).toBe(1);
  expect(f.store.listTransients()).toEqual([]);
});

it("deletes the message after a crash during the request", async () => {
  const f = setup();
  f.telegram.answer = () => new Promise<Response>(() => undefined);
  const crashed = f.start();
  crashed.registerExisting(f.card, 7);
  void crashed.remove(f.card.id);
  await vi.waitFor(() => {
    expect(f.calls).toEqual(["deleteMessage"]);
  });
  // One record: a second one could delete a message that is in use again.
  expect(f.store.listTransients()).toMatchObject([
    { id: "undeleted/1/7", messageId: 7 },
  ]);
  f.telegram.answer = deleted;
  // Not while the first request can still be on its way.
  expect(await f.sweepAt(f.start(), 34_999)).toBe(0);
  expect(await f.sweepAt(f.start(), 35_000)).toBe(1);
  expect(f.store.listTransients()).toEqual([]);
});

it.each([400, 403])(
  "does not repeat a deletion that Telegram refused with %i",
  async (code) => {
    const f = setup();
    const manager = f.start();
    manager.registerExisting(f.card, 7);
    f.telegram.answer = rejected(code);
    await manager.remove(f.card.id);
    expect(f.calls).toEqual(["deleteMessage", "editMessageReplyMarkup"]);
    expect(f.store.listTransients()).toEqual([]);
  },
);

it("makes ever fewer attempts and gives up after 48 hours", async () => {
  const f = setup();
  const manager = f.start();
  manager.registerExisting(f.card, 7);
  f.telegram.answer = rejected(502);
  await manager.remove(f.card.id);
  const attempts: number[] = [];
  for (let second = 1; second <= 1000; second++)
    if ((await f.sweepAt(manager, second * 1000)) > 0) attempts.push(second);
  expect(attempts).toEqual([5, 10, 20, 40, 80, 160, 320, 620, 920]);
  expect(await f.sweepAt(manager, 48 * HOUR - 1)).toBe(1);
  expect(f.store.listTransients()).toHaveLength(1);
  // Telegram refuses to delete the message by now; the buttons can still go.
  expect(await f.sweepAt(manager, 49 * HOUR)).toBe(1);
  expect(f.calls.at(-1)).toBe("editMessageReplyMarkup");
  expect(f.store.listTransients()).toEqual([]);
});

it("makes one attempt at a time and pauses all of them after a failure", async () => {
  const f = setup();
  const manager = f.start();
  for (const messageId of [7, 8, 9]) {
    const id = `request/${String(messageId)}`;
    manager.registerExisting({ ...f.card, id }, messageId);
    await manager.remove(id);
  }
  // A hanging connection must not hold the engine once per message.
  expect(await f.sweepAt(manager, 5000)).toBe(1);
  expect(await f.sweepAt(manager, 9999)).toBe(0);
  f.telegram.answer = deleted;
  for (const left of [2, 1, 0]) {
    expect(await f.sweepAt(manager, 10_000)).toBe(1);
    expect(f.store.listTransients()).toHaveLength(left);
  }
});

it("lets a rate limit hold up the retries of other messages", async () => {
  const f = setup();
  const manager = f.start();
  manager.registerExisting(f.card, 7);
  await manager.remove(f.card.id);
  f.telegram.answer = rejected(429, 60);
  manager.registerExisting(f.card, 8);
  await manager.remove(f.card.id);
  f.telegram.answer = deleted;
  expect(await f.sweepAt(manager, 59_999)).toBe(0);
  expect(await f.sweepAt(manager, 60_000)).toBe(1);
  expect(f.messageIds).toEqual([7, 8, 7]);
});

it("does not hold up a new message with the same ID", async () => {
  const f = setup();
  const manager = f.start();
  manager.registerExisting(f.card, 7);
  await manager.remove(f.card.id);
  expect(await manager.create(f.card, () => Promise.resolve(8))).toBe(8);
  f.telegram.answer = deleted;
  await f.sweepAt(manager, 5000);
  expect(f.messageIds).toEqual([7, 7]);
  expect(f.store.listTransients()).toMatchObject([
    { id: "request/a", messageId: 8 },
  ]);
});

it("leaves a failed deletion to the sweep when commands are cleared", async () => {
  const f = setup();
  const manager = f.start();
  manager.registerExisting({ ...f.card, id: "command/1", kind: "command" }, 7);
  await manager.removeKind("command", "1");
  await manager.removeKind("command", "1");
  expect(f.calls).toEqual(["deleteMessage"]);
});
