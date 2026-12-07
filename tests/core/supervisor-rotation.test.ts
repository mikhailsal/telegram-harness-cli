import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HarnessAdapter } from "../../src/adapters/contract.js";
import { parseConfig } from "../../src/core/config.js";
import type { RuntimeContext } from "../../src/core/context.js";
import type { TurnEngine } from "../../src/core/engine.js";
import { Supervisor } from "../../src/core/supervisor.js";
import { codexHarness } from "../../src/harnesses/codex.js";
import { openStore, type Store } from "../../src/store/index.js";

let directory: string;
let store: Store;
const at = "2026-11-02T12:00:00.000Z";
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "thc-supervisor-rotation-"));
  store = openStore(join(directory, "db"));
  store.putEntity({ id: "e", directory, botId: "1", createdAt: at });
});
afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  rmSync(directory, { recursive: true, force: true });
});
const closed = new Set<HarnessAdapter>();
function adapter(session: () => Promise<{ id: string }>): HarnessAdapter {
  const value = {
    newSession: vi.fn(session),
    close: () => {
      closed.add(value as unknown as HarnessAdapter);
      return Promise.resolve();
    },
  };
  return value as unknown as HarnessAdapter;
}
function supervisor(prior: HarnessAdapter, next: HarnessAdapter) {
  const log = vi.fn();
  store.activateSession(
    {
      id: "s0",
      entityId: "e",
      harness: "codex-protocol",
      externalId: "old",
      startedAt: at,
      endedAt: null,
    },
    JSON.stringify({ kind: "protocol", sessionId: "old" }),
  );
  const ctx = {
    store,
    config: parseConfig({
      token: { env: "TOKEN" },
      allowlist: [1],
      sandbox: "read-only",
    }),
    entityId: "e",
    sessionId: "s0",
    adapter: prior,
    signal: new AbortController().signal,
    now: () => new Date(at),
    log,
  } as unknown as RuntimeContext;
  const factory = () => Promise.resolve(next);
  return {
    ctx,
    log,
    supervisor: new Supervisor(ctx, {} as TurnEngine, {
      factory,
      freshFactory: factory,
      startDaemon: vi.fn(),
    }),
  };
}

it("ends the new harness session when its activation fails", async () => {
  const terminate = vi
    .spyOn(codexHarness, "terminate")
    .mockResolvedValue(undefined);
  const prior = adapter(() => Promise.resolve({ id: "old" }));
  const next = adapter(() => Promise.reject(new Error("no session")));
  const { ctx, supervisor: running } = supervisor(prior, next);
  // protects=a failed /new leaves no orphan harness session and keeps the old adapter; fails_when=the new session is left running or replaces the old one; no_claim=a real tmux pane
  await expect(running.rotate()).rejects.toThrow("no session");
  expect(terminate).toHaveBeenCalledWith(next);
  expect(closed.has(next)).toBe(true);
  expect(ctx.adapter).toBe(prior);
});

it("logs a failed cleanup of the previous session and still switches", async () => {
  vi.spyOn(codexHarness, "terminate").mockRejectedValue(new Error("gone"));
  const prior = adapter(() => Promise.resolve({ id: "old" }));
  const next = adapter(() => Promise.resolve({ id: "thread-two" }));
  const { ctx, log, supervisor: running } = supervisor(prior, next);
  await running.rotate();
  // protects=/new completes even when the old session cannot be ended, and the failure is logged; fails_when=the switch is undone or the failure is silent; no_claim=none beyond protects
  expect(ctx.adapter).toBe(next);
  expect(log).toHaveBeenCalledWith("adapter.previous-session-cleanup-failed");
  expect(closed.has(prior)).toBe(true);
  expect(store.getSession(ctx.sessionId)?.harness).toBe("codex-protocol");
});

it("keeps the previous session active until its worker can be retired", async () => {
  const prior = adapter(() => Promise.resolve({ id: "old" }));
  const prepare = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(new Error("cleanup failed"))
    .mockResolvedValue(undefined);
  prior.prepareSessionRotation = prepare;
  const next = adapter(() => Promise.resolve({ id: "thread-two" }));
  const { ctx, supervisor: running } = supervisor(prior, next);
  await expect(running.rotate(7)).resolves.toBe("cleanup-failed");
  expect(ctx.adapter).toBe(prior);
  expect(ctx.store.getCursor("new-completed/7")).toBeUndefined();
  await expect(running.rotate(7)).resolves.toBeUndefined();
  expect(ctx.adapter).toBe(next);
  expect(ctx.store.getCursor("new-completed/7")).toBeTruthy();
  expect(prepare).toHaveBeenCalledTimes(2);
});
