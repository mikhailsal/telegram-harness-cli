import { expect, it, vi } from "vitest";
import type { AdapterEvent } from "../../src/adapters/contract.js";
import { Commands } from "../../src/core/commands.js";
import { AdapterEvents } from "../../src/core/events.js";
import {
  later,
  settingsHeld,
  settingsIdle,
} from "../../src/core/harness-settings-runner.js";
import { applySetting } from "../../src/core/settings-audit.js";
import {
  catalogModels,
  command,
  decision,
  model,
  settingsFixture,
  telegramTurn,
} from "./harness-settings-fixture.js";

type Fixture = ReturnType<typeof settingsFixture>;
const commands = (f: Fixture) => new Commands(f.ctx, { finish: () => false });
async function run(f: Fixture, event: ReturnType<typeof command>) {
  await commands(f).run(event);
  await settingsIdle(f.ctx);
}
async function tap(f: Fixture, data: string, messageId: number, updateId = 50) {
  await commands(f).decision(decision(data, messageId, updateId));
  await settingsIdle(f.ctx);
}
const desired = (f: Fixture) =>
  JSON.parse(
    f.store.getCursor("harness-settings/desired") ?? "null",
  ) as unknown;
const audit = { updateId: 9, chatId: "1", userId: "1", sentAt: "" };
const notFound: AdapterEvent = {
  kind: "turn-error",
  sessionId: "thread",
  cursor: "turn-error/turn-7",
  turnId: "turn-7",
  errorCode: "modelNotFound",
};
async function notify(f: Fixture) {
  telegramTurn(f.store, "turn-7");
  await new AdapterEvents(f.ctx, { finish: () => false }).apply(notFound);
  await settingsIdle(f.ctx);
}

it("refuses an effort from a card shown for a model that is no longer current", async () => {
  const f = settingsFixture();
  await run(f, command("effort"));
  await run(f, command("model", "beta", 2));
  await tap(f, "effort:2", 100);
  expect(desired(f)).toEqual({ model: "beta", effort: "minimal" });
  const edited = String(f.editMessageText.mock.calls[0]?.[2] as unknown);
  expect(edited).toMatch(/^The setting changed meanwhile/u);
  expect(edited).toContain("Reasoning effort for beta");
});

it("keeps the recover button stale after the owner returns to the rejected model", async () => {
  const f = settingsFixture({
    models: [...catalogModels(), model("retired")],
    running: { model: "retired" },
  });
  f.store.setCursor("chat-id", "1");
  applySetting(f.ctx, audit, "harness", { model: "retired" });
  await notify(f);
  expect(settingsHeld(f.ctx)).toBe(true);
  await run(f, command("model", "beta", 2));
  await tap(f, "recover", 100);
  expect(f.answerCallback).toHaveBeenLastCalledWith(
    "cb-50",
    "Already resolved",
  );
  expect(desired(f)).toEqual({ model: "beta", effort: "minimal" });
  await run(f, command("model", "retired", 51));
  await tap(f, "recover", 100, 52);
  expect(f.answerCallback).toHaveBeenLastCalledWith(
    "cb-52",
    "Already resolved",
  );
  expect(desired(f)).toEqual({ model: "retired", effort: "medium" });
});

// Value: protects=tapping an effort card updates the effort without lifting a hold on that model; fails_when=a queued turn can run on the rejected model after the tap; why_new=the engine regression checks typed /effort; seam=none; no_claim=live Telegram callback delivery
it("keeps the hold when the owner picks an effort from a card", async () => {
  const f = settingsFixture({ models: [...catalogModels(), model("retired")] });
  f.store.setCursor("chat-id", "1");
  applySetting(f.ctx, audit, "harness", { model: "retired" });
  await notify(f);
  await run(f, command("effort", "", 2));
  await tap(f, "effort:2", 101);
  expect(desired(f)).toEqual({ model: "retired", effort: "high" });
  expect(settingsHeld(f.ctx)).toBe(true);
});

it("does not hold messages for an agent that ignores the model", () => {
  const f = settingsFixture({ configure: false });
  applySetting(f.ctx, audit, "harness", { model: "retired" });
  f.store.setCursor("settings-blocked", "retired");
  expect(settingsHeld(f.ctx)).toBe(false);
});

// Value: protects=an existing recovery button survives a tier change after upgrading; fails_when=the stored snapshot's old effort or tier makes the tap stale; why_new=new notices only need to store the rejected model; seam=none; no_claim=production database migration
it("recovers from a notice that stored the previous full settings snapshot", async () => {
  const f = settingsFixture();
  f.store.setCursor(
    "harness-settings/desired",
    JSON.stringify({ model: "retired", effort: "low" }),
  );
  f.store.setCursor("settings-blocked", "retired");
  f.store.setCursor(
    "settings-recover/1/100",
    JSON.stringify({ version: f.store.getCursor("harness-settings/desired") }),
  );
  await run(f, command("fast", "off", 2));
  await tap(f, "recover", 100);
  expect(desired(f)).toEqual({
    model: "alpha",
    effort: "medium",
    serviceTier: null,
  });
  expect(settingsHeld(f.ctx)).toBe(false);
});

// Value: protects=the recovery button stays usable when the default temporarily points at the rejected model; fails_when=a tap consumes the button without unblocking the queue; why_new=no recovery test changed the catalog's default after notification; seam=none; no_claim=live catalog behavior
it("keeps the recover button available if the catalog makes the rejected model default", async () => {
  const f = settingsFixture();
  f.store.setCursor("chat-id", "1");
  applySetting(f.ctx, audit, "harness", { model: "retired" });
  await notify(f);
  f.listModels.mockResolvedValueOnce([model("retired", { isDefault: true })]);
  await tap(f, "recover", 100);
  expect(f.texts().at(-1)).toContain("Pick another model with /model");
  expect(settingsHeld(f.ctx)).toBe(true);
  await tap(f, "recover", 100, 51);
  expect(desired(f)).toEqual({ model: "alpha", effort: "medium" });
  expect(settingsHeld(f.ctx)).toBe(false);
});

it("reports a late rejection without holding or offering to replace a newer model choice", async () => {
  const f = settingsFixture({ models: [...catalogModels(), model("old")] });
  f.store.setCursor("chat-id", "1");
  telegramTurn(f.store, "turn-7", "old");
  applySetting(f.ctx, audit, "harness", { model: "beta" });
  await notify(f);
  expect(settingsHeld(f.ctx)).toBe(false);
  expect(f.texts()[0]).toContain("old was unavailable");
  expect(f.lastMarkup()).toBeUndefined();
  await run(f, command("model", "old", 10));
  expect(desired(f)).toMatchObject({ model: "old" });
  expect(settingsHeld(f.ctx)).toBe(false);
});

it("leaves a reselected model running after a rejection of a legacy submission", async () => {
  const f = settingsFixture({ models: [...catalogModels(), model("retired")] });
  f.store.setCursor("chat-id", "1");
  f.store.setCursor(
    "harness-settings/desired",
    JSON.stringify({ model: "retired" }),
  );
  telegramTurn(f.store, "turn-7", "retired");
  await run(f, command("model", "beta", 2));
  await run(f, command("model", "retired", 3));
  await notify(f);
  expect(f.texts().at(-1)).toContain("retired was unavailable");
  expect(f.lastMarkup()).toBeUndefined();
  expect(settingsHeld(f.ctx)).toBe(false);
});

// Value: protects=recovery from the thread's rejected model works when a saved override is malformed; fails_when=the notice renders a button that is immediately stale; why_new=existing malformed-cursor coverage checks recovery button storage, not the desired settings cursor; seam=none; no_claim=live catalog behavior
it("offers a usable recovery for the thread's model with an unreadable override", async () => {
  const f = settingsFixture({ running: { model: "retired" } });
  f.store.setCursor("chat-id", "1");
  f.store.setCursor("harness-settings/desired", "{");
  telegramTurn(f.store, "turn-7", "none");
  await notify(f);
  await tap(f, "recover", 100);
  expect(desired(f)).toEqual({ model: "alpha", effort: "medium" });
});

it("does not hold the queue when the notice cannot reach the owner", async () => {
  const f = settingsFixture();
  applySetting(f.ctx, audit, "harness", { model: "retired" });
  await notify(f);
  expect(settingsHeld(f.ctx)).toBe(false);
  f.store.setCursor("chat-id", "1");
  f.sendMessage.mockRejectedValueOnce(new Error("403"));
  telegramTurn(f.store, "turn-8");
  await new AdapterEvents(f.ctx, { finish: () => false }).apply({
    ...notFound,
    turnId: "turn-8",
  });
  await settingsIdle(f.ctx);
  expect(settingsHeld(f.ctx)).toBe(false);
  expect(f.log).toHaveBeenCalledWith("settings.commit-failed");
});

it("logs a failing pump after a commit instead of rejecting unhandled", async () => {
  const f = settingsFixture();
  const commit = vi.fn().mockResolvedValue(undefined);
  later(
    f.ctx,
    async (action) => {
      await action();
      throw new Error("pump");
    },
    () => Promise.resolve(1),
    commit,
  );
  await settingsIdle(f.ctx);
  expect(commit).toHaveBeenCalledWith({ ok: true, value: 1 });
  expect(f.log).toHaveBeenCalledWith("settings.pump-failed");
});

it("drops a recover tap when the setting changes while the list is read", async () => {
  const f = settingsFixture({ running: { model: "retired" } });
  f.store.setCursor("chat-id", "1");
  applySetting(f.ctx, audit, "harness", { model: "retired" });
  await notify(f);
  let release: (() => void) | undefined;
  f.listModels.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => {
          resolve([]);
        };
      }),
  );
  await commands(f).decision(decision("recover", 100));
  await new Promise((resolve) => setImmediate(resolve));
  applySetting(f.ctx, { ...audit, updateId: 10 }, "harness", { model: "beta" });
  release?.();
  await settingsIdle(f.ctx);
  expect(f.texts().at(-1)).toBe("Already resolved");
  expect(desired(f)).toEqual({ model: "beta" });
});

it("treats unreadable recover and sent cursors as absent", async () => {
  const f = settingsFixture();
  f.store.setCursor("settings-recover/1/100", "1");
  f.store.setCursor("settings-recover/1/101", "{");
  await tap(f, "recover", 100);
  await tap(f, "recover", 101, 51);
  expect(
    f.answerCallback.mock.calls.map((call) => String(call[1] as unknown)),
  ).toEqual(["Already resolved", "Already resolved"]);
  f.store.setCursor("chat-id", "1");
  f.store.setCursor("turn-execution/tg-turn-7/submit", "{");
  applySetting(f.ctx, audit, "harness", { model: "beta" });
  await notify(f);
  expect(f.store.getCursor("settings-blocked")).toBeUndefined();
});

it("leaves Telegram's queue alone when a TUI turn hits an unknown model", async () => {
  const f = settingsFixture();
  f.store.setCursor("chat-id", "1");
  applySetting(f.ctx, audit, "harness", { model: "beta" });
  await new AdapterEvents(f.ctx, { finish: () => false }).apply(notFound);
  await settingsIdle(f.ctx);
  expect(f.store.getCursor("settings-blocked")).toBeUndefined();
  expect(f.texts()).toHaveLength(0);
  expect(f.log).toHaveBeenCalledWith("settings.model-unavailable", {
    model: "unknown",
    source: "tui",
  });
});

it("holds nothing when the failing turn sent no model of its own", async () => {
  const f = settingsFixture();
  f.store.setCursor("chat-id", "1");
  telegramTurn(f.store, "turn-7", "none");
  applySetting(f.ctx, audit, "harness", { model: "beta" });
  await notify(f);
  expect(f.store.getCursor("settings-blocked")).toBeUndefined();
  expect(f.texts()[0]).toContain("alpha was unavailable");
  expect(f.lastMarkup()).toBeUndefined();
});
