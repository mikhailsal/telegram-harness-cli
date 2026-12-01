import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { recoverHarnessSwitch } from "../../src/core/adapter.js";
import { processIdentity } from "../../src/core/agy-attach.js";
import { parseConfig } from "../../src/core/config.js";
import { openStore } from "../../src/store/index.js";

function config(harness: "codex" | "agy") {
  return parseConfig({
    token: { env: "THC_TEST_BOT_TOKEN" },
    allowlist: [1],
    sandbox: "danger-full-access",
    harness,
  });
}

it("keeps an active harness-switch owner and recovers after the owner exits", async () => {
  const directory = mkdtempSync(join(tmpdir(), "thc-switch-owner-"));
  const store = openStore(join(directory, "store.db"));
  try {
    const identity = await processIdentity(process.pid);
    assert.ok(identity);
    const live = JSON.stringify(identity);
    expect(store.reserveHarnessSwitch("agy", live)).toBe(true);
    expect(store.reserveHarnessSwitch("agy", "another requester")).toBe(false);
    await recoverHarnessSwitch(config("codex"), store);
    expect(store.getCursor("harness-switch")).toBe("agy");
    expect(store.releaseHarnessSwitch("agy", "other owner")).toBe(false);
    store.setCursor(
      "harness-switch-owner",
      JSON.stringify({ ...identity, start: "old process" }),
    );
    await recoverHarnessSwitch(config("codex"), store);
    expect(store.getCursor("harness-switch")).toBe("");
    expect(store.getCursor("harness-switch-owner")).toBe("");
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("completes a harness switch whose configuration was already saved", async () => {
  const directory = mkdtempSync(join(tmpdir(), "thc-switch-saved-"));
  const store = openStore(join(directory, "store.db"));
  try {
    const now = new Date(0).toISOString();
    store.putEntity({ id: "project", directory, botId: "1", createdAt: now });
    store.putSession({
      id: "old",
      entityId: "project",
      harness: "codex",
      externalId: "external",
      startedAt: now,
      endedAt: null,
    });
    store.setCursor("active-session", "old");
    store.setCursor("adapter-descriptor", "old-descriptor");
    expect(store.reserveHarnessSwitch("agy", "owner")).toBe(true);
    await recoverHarnessSwitch(config("agy"), store);
    expect(store.getSession("old")?.endedAt).toBeTruthy();
    expect(store.getCursor("active-session")).toBe("");
    expect(store.getCursor("adapter-descriptor")).toBe("");
    expect(store.getCursor("harness-switch-owner")).toBe("");
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("refuses to save a harness switch if a terminal turn began while stopping", () => {
  const directory = mkdtempSync(join(tmpdir(), "thc-switch-terminal-"));
  const store = openStore(join(directory, "store.db"));
  try {
    const now = new Date(0).toISOString();
    store.putEntity({ id: "project", directory, botId: "1", createdAt: now });
    expect(store.reserveHarnessSwitch("agy", "owner")).toBe(true);
    expect(store.canFinishHarnessSwitch("agy")).toBe(true);
    store.createTurn({
      id: "new",
      entityId: "project",
      source: "terminal",
      createdAt: now,
    });
    expect(store.transitionTurn("new", "queued", "active")).toBe(true);
    expect(store.canFinishHarnessSwitch("agy")).toBe(false);
    expect(store.finishHarnessSwitch("agy", now)).toBe(false);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
