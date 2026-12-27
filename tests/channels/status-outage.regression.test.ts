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
  const calls: { method: string; draft: unknown; body: unknown }[] = [];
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
        body: init?.body,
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
function rateLimited(): Promise<Response> {
  return Promise.resolve(
    Response.json({
      ok: false,
      error_code: 429,
      description: "Too Many Requests",
      parameters: { retry_after: 1 },
    }),
  );
}
function after(
  ms: number,
  answer: () => Promise<Response>,
): () => Promise<Response> {
  return () =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    }).then(answer);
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
    // They show new texts. The 20-second heartbeat may repeat one.
    const texts = new Set(calls.slice(-8).map((call) => call.body));
    expect(texts.size).toBeGreaterThanOrEqual(6);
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

it.each([
  ["a request fails at once", after(0, offline)],
  ["a request fails after new updates", after(1500, offline)],
  ["a request fails after eight seconds", after(8000, offline)],
])("keeps the status of a long task when %s", async (_, failure) => {
  // protects=one lost request does not hide the status of a long task; fails_when=the retry waits for the 20-second interval or for a slow failure plus the delay; no_claim=an outage longer than the 30 seconds a draft lives
  const { calls, telegram, store, status, run } = setup();
  const secondsToNextRequest = async (): Promise<number> => {
    const before = calls.length;
    let seconds = 0;
    while (calls.length === before && seconds < 40) {
      await run(1);
      seconds++;
    }
    return seconds;
  };
  try {
    await run(660);
    await secondsToNextRequest();
    telegram.answer = failure;
    const pause = await secondsToNextRequest();
    telegram.answer = () => Promise.resolve(ok());
    const retry = await secondsToNextRequest();
    expect(pause).toBeGreaterThanOrEqual(15);
    expect(pause + retry).toBeLessThan(30);
    // The usual pause applies again after the retry.
    const next = await secondsToNextRequest();
    expect(next).toBeGreaterThanOrEqual(15);
    expect(next).toBeLessThan(30);
    expect(new Set(calls.map((call) => call.method))).toEqual(
      new Set(["sendRichMessageDraft"]),
    );
  } finally {
    await status.stop();
    store.close();
  }
});

it("brings a moved status back when its first request fails", async () => {
  // protects=the status follows a new message on a long task despite a lost request; fails_when=the retry waits for the 20-second interval; no_claim=none beyond protects
  const { calls, telegram, store, status, run } = setup();
  try {
    await run(660);
    await status.pause();
    const before = calls.length;
    telegram.answer = offline;
    status.resume();
    await run(2);
    telegram.answer = () => Promise.resolve(ok());
    await run(4);
    expect(calls.slice(before).map((call) => call.method)).toEqual([
      "sendRichMessageDraft",
      "sendRichMessageDraft",
    ]);
  } finally {
    await status.stop();
    store.close();
  }
});

it("does not send many requests during a long outage", async () => {
  // protects=a long task keeps its usual pace while Telegram fails; fails_when=the quick retry never ends; no_claim=tasks younger than ten minutes
  const { telegram, store, status, run } = setup();
  try {
    await run(660);
    telegram.answer = badGateway;
    await run(60);
    const failed = await run(600);
    expect(failed).toBeGreaterThanOrEqual(25);
    expect(failed).toBeLessThanOrEqual(35);
  } finally {
    await status.stop();
    store.close();
  }
});

it.each([
  ["the network fails", offline],
  ["Telegram asks to wait", rateLimited],
])("sends nothing after the task ended when %s", async (_, failure) => {
  // protects=a finished task gets no late status; fails_when=the failure of the last request starts the updates again or sends a message; no_claim=none beyond protects
  const { calls, telegram, store, status, run } = setup();
  try {
    telegram.answer = after(5000, failure);
    await run(1);
    telegram.answer = () => Promise.resolve(ok());
    const stopped = status.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    await stopped;
    expect(calls.map((call) => call.method)).toEqual(["sendRichMessageDraft"]);
  } finally {
    store.close();
  }
});
