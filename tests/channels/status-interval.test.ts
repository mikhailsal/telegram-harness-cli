import { afterEach, expect, it, vi } from "vitest";
import { ChannelStatus, TelegramChannel } from "../../src/channels/index.js";

afterEach(() => vi.useRealTimers());

function setup() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  const channel = new TelegramChannel({
    token: "123:abc",
    allowedUserIds: [1],
    fetch: () => Promise.resolve(Response.json({ ok: true, result: true })),
  });
  const draft = vi.spyOn(channel, "draft");
  const status = new ChannelStatus(channel, 1, 42);
  let second = 0;
  // The engine refreshes the text, which holds the elapsed time, every second.
  const run = async (seconds: number): Promise<number> => {
    const before = draft.mock.calls.length;
    for (let i = 0; i < seconds; i++) {
      status.update(`Thinking ${String(second++)}`);
      await vi.advanceTimersByTimeAsync(1000);
    }
    return draft.mock.calls.length - before;
  };
  return { status, draft, run };
}

it("updates a long task less often but keeps its draft visible", async () => {
  // protects=a task of many hours stays far from Telegram's limits; fails_when=the status keeps changing every second, or pauses past the 30 seconds a draft lives; no_claim=the exact limit Telegram applies
  const { status, draft, run } = setup();
  try {
    expect(await run(60)).toBeGreaterThan(50);
    // Every 5 seconds until the tenth minute, plus the heartbeats.
    const middle = await run(540);
    expect(middle).toBeGreaterThanOrEqual(100);
    expect(middle).toBeLessThan(150);
    await run(60);
    const sentAt: number[] = [];
    draft.mockImplementation(() => {
      sentAt.push(Date.now());
      return Promise.resolve();
    });
    // Two updates may meet when the heartbeat falls right after a change.
    const late = await run(3600);
    expect(late).toBeGreaterThanOrEqual(170);
    expect(late).toBeLessThanOrEqual(370);
    const pauses = sentAt.slice(1).map((at, i) => at - (sentAt[i] ?? at));
    expect(pauses.length).toBeGreaterThanOrEqual(169);
    expect(Math.max(...pauses)).toBeLessThan(30_000);
  } finally {
    await status.stop();
  }
});

it("shows a moved status at once on a long task", async () => {
  // protects=the status follows a new message without the long pause; fails_when=resume waits for the 20-second interval; no_claim=none beyond protects
  const { status, draft, run } = setup();
  try {
    await run(700);
    await status.pause();
    const before = draft.mock.calls.length;
    status.resume();
    await vi.advanceTimersByTimeAsync(1000);
    expect(draft.mock.calls.length).toBe(before + 1);
  } finally {
    await status.stop();
  }
});
