import { expect, it } from "vitest";
import type { RuntimeContext } from "../../src/core/context.js";
import type { TurnEngine } from "../../src/core/engine.js";
import { ConflictWatch, pollLoop } from "../../src/core/runtime-poll.js";

const seconds = (watch: ConflictWatch, times: number[]): boolean[] =>
  times.map((time) => watch.lasts(time * 1000));

it("calls a conflict real only after a minute", () => {
  // protects=the bridge's own old poll is not reported as a second bot; fails_when=the first conflicts after a lost connection count as lasting; no_claim=how long Telegram really keeps an old poll
  const watch = new ConflictWatch();
  expect(seconds(watch, [0, 1, 3, 7, 15, 31, 52])).not.toContain(true);
  expect(seconds(watch, [60, 100])).toEqual([true, true]);
});

it("measures a later conflict from its own start", () => {
  // protects=two short conflicts far apart stay quiet, and a second bot is still found when polls succeed in between; fails_when=the gap is ignored, or every pause restarts the minute; no_claim=the timing of a real second bot
  expect(seconds(new ConflictWatch(), [0, 30, 151, 200])).not.toContain(true);
  expect(seconds(new ConflictWatch(), [0, 110])).toEqual([false, true]);
});

it("logs a short conflict but sends no warning", async () => {
  // protects=thc status and bridge.log still show a conflict at once; fails_when=the warning is sent on the first conflict, or the conflict leaves no trace; no_claim=the text of the warning
  const controller = new AbortController();
  const cursors = new Map<string, string>();
  const logged: string[] = [];
  const notices: string[] = [];
  const ctx = {
    signal: controller.signal,
    now: () => new Date(0),
    config: { allowlist: [1] },
    store: {
      getCursor: (key: string) => cursors.get(key),
      setCursor: (key: string, value: string) => cursors.set(key, value),
    },
    channel: {
      poll: () =>
        Promise.reject(Object.assign(new Error("x"), { error_code: 409 })),
    },
    notice: {
      show: (key: string) => {
        notices.push(key);
        return Promise.resolve();
      },
    },
    log: (event: string) => {
      logged.push(event);
      // The loop has nothing left to do after this conflict.
      setImmediate(() => {
        controller.abort();
      });
    },
  } as unknown as RuntimeContext;
  await pollLoop(ctx, {} as TurnEngine);
  expect(logged).toEqual(["telegram.conflict"]);
  expect(cursors.get("poll-conflict")).toBe("1");
  expect(notices).toEqual([]);
});
