import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProtocolAdapter } from "../../src/adapters/codex-protocol/index.js";
import { CodexTmuxAdapter } from "../../src/adapters/codex-tmux/index.js";
import {
  SessionEndedError,
  type AdapterEvent,
} from "../../src/adapters/contract.js";
import * as paneProcess from "../../src/adapters/pane-process.js";
import { openAdapter } from "../../src/core/adapter.js";
import { parseConfig } from "../../src/core/config.js";
import { CodexModeBusyError } from "../../src/harnesses/codex-mode.js";
import { openStore, type Store } from "../../src/store/index.js";

let directory: string;
let store: Store;
const at = "2026-10-31T10:00:00Z";
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "thc-codex-mode-"));
  store = openStore(join(directory, "db"));
  store.putEntity({ id: "e", directory, botId: "1", createdAt: at });
});
afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  rmSync(directory, { recursive: true, force: true });
});
const protocol = { kind: "protocol", sessionId: "thread" };
const tmux = () => ({
  kind: "tmux",
  descriptor: {
    server: "thc-00000000-0000-0000-0000-000000000000",
    localId: "local",
    identity: { paneId: "%1", pid: "1", executable: "codex", startTime: "1" },
    cwd: directory,
    threadId: "",
    rolloutPath: "",
    cursor: 0,
    startedAt: 1,
    originator: "thc-00000000-0000-0000-0000-000000000000",
  },
});
function change(saved: object, adapter: "protocol" | "tmux") {
  store.setCursor("adapter-descriptor", JSON.stringify(saved));
  const config = parseConfig({
    token: { env: "TOKEN" },
    allowlist: [1],
    sandbox: "read-only",
    codex: {
      adapter,
      executable: process.execPath,
      socket: join(directory, "missing.sock"),
    },
  });
  return openAdapter(directory, config, store);
}
function startTurn(): void {
  store.createTurn({
    id: "t",
    entityId: "e",
    source: "telegram",
    createdAt: at,
  });
  store.transitionTurn("t", "queued", "submitting");
}
const started = (turnId: string): AdapterEvent => ({
  kind: "turn-started",
  sessionId: "thread",
  turnId,
  cursor: "10",
});
const finished: AdapterEvent = {
  kind: "turn-completed",
  sessionId: "thread",
  turnId: "typed",
  cursor: "20",
  text: "answer",
};
function previousPane(alive: boolean, replay: AdapterEvent[] = []) {
  vi.spyOn(paneProcess, "liveProcess").mockResolvedValue(alive);
  const previous = new CodexTmuxAdapter({
    cwd: directory,
    codexHome: directory,
    executable: process.execPath,
    sandbox: "read-only",
    persistSubmission: () => Promise.resolve(),
  });
  const terminate = vi
    .spyOn(previous, "terminateSession")
    .mockResolvedValue(undefined);
  const reconcile = vi.spyOn(previous, "reconcile").mockResolvedValue(replay);
  vi.spyOn(CodexTmuxAdapter, "restore").mockResolvedValue(previous);
  return Object.assign(terminate, { reconcile });
}

it("ends an idle session of the other mode", async () => {
  const adapter = await change(protocol, "tmux");
  await expect(adapter.reopen?.()).rejects.toBeInstanceOf(SessionEndedError);
  await adapter.close();
});
it("does not leave a running daemon task behind", async () => {
  startTurn();
  const adapter = await change(protocol, "tmux");
  await expect(adapter.reopen?.()).rejects.toEqual(
    new CodexModeBusyError("protocol"),
  );
  await adapter.close();
});
it("does not leave a daemon task that the bridge has not seen", async () => {
  vi.spyOn(ProtocolAdapter.prototype, "reconcile").mockResolvedValue([
    started("typed"),
  ]);
  const adapter = await change(protocol, "tmux");
  await expect(adapter.reopen?.()).rejects.toEqual(
    new CodexModeBusyError("protocol"),
  );
  await adapter.close();
});
it("hands over an unseen answer of the daemon", async () => {
  vi.spyOn(ProtocolAdapter.prototype, "reconcile").mockResolvedValue([
    started("typed"),
    finished,
  ]);
  const adapter = await change(protocol, "tmux");
  await expect(adapter.reopen?.()).rejects.toMatchObject({
    name: "SessionEndedError",
    unseen: [started("typed"), finished],
  });
  await adapter.close();
});
it("hands over a known task that the daemon finished meanwhile", async () => {
  startTurn();
  // The bridge never learned the Codex ID of this submission.
  store.createRequest({
    id: "r",
    turnId: "t",
    kind: "approval",
    payload: "{}",
    createdAt: at,
  });
  const replay: AdapterEvent[] = [
    started("typed"),
    { ...started("typed"), kind: "input", cursor: "15", correlationId: "t" },
    finished,
  ];
  // A cursor that only the bridge knows must not hide the history.
  store.setCursor("adapter-cursor", "lost/t");
  const reconcile = vi
    .spyOn(ProtocolAdapter.prototype, "reconcile")
    .mockResolvedValue(replay);
  const adapter = await change(protocol, "tmux");
  await expect(adapter.reopen?.()).rejects.toMatchObject({
    name: "SessionEndedError",
    unseen: replay,
  });
  expect(reconcile).toHaveBeenCalledWith(undefined);
  await adapter.close();
});
it.each([
  ["s", new CodexModeBusyError("protocol")],
  // The daemon thread of an earlier session cannot confirm the stop.
  ["later", { name: "SessionEndedError" }],
])(
  "heeds an unconfirmed safety stop only in its own session, now %s",
  async (active, expected) => {
    store.putSession({
      id: "s",
      entityId: "e",
      harness: "codex-protocol",
      externalId: "thread",
      startedAt: at,
      endedAt: null,
    });
    startTurn();
    store.transitionTurn("t", "submitting", "active", {
      sessionId: "s",
      externalTurnId: "typed",
    });
    store.transitionTurn("t", "active", "failed");
    store.setCursor("secret-interrupt/t", "typed");
    store.setCursor("active-session", active);
    const adapter = await change(protocol, "tmux");
    await expect(adapter.reopen?.()).rejects.toMatchObject(expected);
    await adapter.close();
  },
);
it("hands over a submission that finished before its confirmation", async () => {
  startTurn();
  const input: AdapterEvent = {
    kind: "input",
    sessionId: "thread",
    cursor: "15",
    correlationId: "t",
  };
  const terminate = previousPane(true, [started("typed"), input, finished]);
  const adapter = await change(tmux(), "protocol");
  await expect(adapter.reopen?.()).rejects.toBeInstanceOf(SessionEndedError);
  expect(terminate).toHaveBeenCalledTimes(1);
  await adapter.close();
});
it("ends the terminal of an idle tmux session", async () => {
  const terminate = previousPane(true);
  const adapter = await change(tmux(), "protocol");
  await expect(adapter.reopen?.()).rejects.toBeInstanceOf(SessionEndedError);
  expect(terminate).toHaveBeenCalledTimes(1);
  await adapter.close();
});
it("keeps the terminal of a tmux session with a running task", async () => {
  startTurn();
  const terminate = previousPane(true);
  const adapter = await change(tmux(), "protocol");
  await expect(adapter.reopen?.()).rejects.toEqual(
    new CodexModeBusyError("tmux"),
  );
  expect(terminate).not.toHaveBeenCalled();
  await adapter.close();
});
it("gives up a task whose terminal has already ended", async () => {
  startTurn();
  const terminate = previousPane(false);
  const adapter = await change(tmux(), "protocol");
  await expect(adapter.reopen?.()).rejects.toBeInstanceOf(SessionEndedError);
  expect(terminate).not.toHaveBeenCalled();
  await adapter.close();
});
it.each([true, false])(
  "hands over an answer the bridge has not seen, live pane: %s",
  async (alive) => {
    store.setCursor("adapter-cursor", "5");
    const terminate = previousPane(alive, [started("typed"), finished]);
    const adapter = await change(tmux(), "protocol");
    await expect(adapter.reopen?.()).rejects.toMatchObject({
      name: "SessionEndedError",
      unseen: [started("typed"), finished],
    });
    expect(terminate.reconcile).toHaveBeenCalledWith("5");
    expect(terminate).toHaveBeenCalledTimes(alive ? 1 : 0);
    await adapter.close();
  },
);
it("keeps the terminal while a task typed there is running", async () => {
  const terminate = previousPane(true, [started("typed")]);
  const adapter = await change(tmux(), "protocol");
  await expect(adapter.reopen?.()).rejects.toEqual(
    new CodexModeBusyError("tmux"),
  );
  expect(terminate).not.toHaveBeenCalled();
  await adapter.close();
});
it("does not wait for a task that ended with an earlier terminal", async () => {
  startTurn();
  store.transitionTurn("t", "submitting", "active", {
    externalTurnId: "typed",
  });
  store.transitionTurn("t", "active", "interrupted");
  const terminate = previousPane(true, [started("typed")]);
  const adapter = await change(tmux(), "protocol");
  await expect(adapter.reopen?.()).rejects.toBeInstanceOf(SessionEndedError);
  expect(terminate).toHaveBeenCalledTimes(1);
  await adapter.close();
});
it("changes the mode although the old rollout cannot be read", async () => {
  const { reconcile } = previousPane(false);
  reconcile.mockRejectedValue(new Error("unreadable"));
  const adapter = await change(tmux(), "protocol");
  await expect(adapter.reopen?.()).rejects.toMatchObject({
    name: "SessionEndedError",
    unseen: [],
  });
  await adapter.close();
});
