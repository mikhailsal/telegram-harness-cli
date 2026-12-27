import { afterEach, expect, it, vi } from "vitest";
import {
  ChannelStatus,
  TelegramChannel,
  TransientManager,
} from "../../src/channels/index.js";
import { openStore } from "../../src/store/index.js";

afterEach(() => vi.useRealTimers());

function setup() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-27T20:08:23Z"));
  const calls: { method: string; draft: unknown }[] = [];
  const telegram = { answer: () => Promise.resolve(ok()) };
  const channel = new TelegramChannel({
    token: "123:abc",
    allowedUserIds: [1],
    fetch: (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const body = JSON.parse(
        typeof init?.body === "string" ? init.body : "{}",
      ) as { draft_id?: unknown };
      calls.push({
        method: url.split("/").at(-1) ?? "",
        draft: body.draft_id,
      });
      return telegram.answer();
    },
  });
  const store = openStore(":memory:");
  const status = new ChannelStatus(
    channel,
    1,
    42,
    new TransientManager(channel, store),
    "status",
  );
  let second = 0;
  // The engine refreshes the text, which holds the elapsed time, every second.
  const run = async (seconds: number): Promise<number> => {
    const before = calls.length;
    for (let i = 0; i < seconds; i++) {
      status.update(`Thinking ${String(second++)}`);
      await vi.advanceTimersByTimeAsync(1000);
    }
    return calls.length - before;
  };
  return { calls, telegram, store, status, run };
}
function ok(): Response {
  return Response.json({ ok: true, result: true });
}
function offline(): Promise<Response> {
  return Promise.reject(new TypeError("fetch failed"));
}
function badGateway(): Promise<Response> {
  return Promise.resolve(
    Response.json({ ok: false, error_code: 502, description: "Bad Gateway" }),
  );
}

it.each([
  ["the network fails", offline],
  ["Telegram answers with a server error", badGateway],
])("brings the same status back after %s", async (_, failure) => {
  // protects=a running task stays visible after a short outage; fails_when=one lost request ends the status or sends a second one as a message; no_claim=status messages used when drafts are off or rejected
  const { calls, telegram, store, status, run } = setup();
  try {
    await run(2);
    telegram.answer = failure;
    // Slower than the usual second between updates, but never given up.
    const failed = await run(30);
    expect(failed).toBeGreaterThanOrEqual(7);
    expect(failed).toBeLessThanOrEqual(12);
    telegram.answer = () => Promise.resolve(ok());
    await run(4);
    expect(await run(10)).toBeGreaterThanOrEqual(8);
    expect(new Set(calls.map((call) => call.method))).toEqual(
      new Set(["sendRichMessageDraft"]),
    );
    expect(new Set(calls.map((call) => call.draft))).toEqual(new Set([42]));
    expect(store.listTransients()).toEqual([]);
  } finally {
    await status.stop();
    store.close();
  }
});

it("does not retry a status whose task ended during the outage", async () => {
  // protects=a finished task gets no late status; fails_when=the failure of the last request starts the updates again; no_claim=none beyond protects
  const { calls, telegram, store, status, run } = setup();
  let fail: (() => void) | undefined;
  telegram.answer = () =>
    new Promise((_, reject) => {
      fail = () => {
        reject(new TypeError("fetch failed"));
      };
    });
  try {
    await run(1);
    const stopped = status.stop();
    fail?.();
    await stopped;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls.map((call) => call.method)).toEqual(["sendRichMessageDraft"]);
  } finally {
    store.close();
  }
});
