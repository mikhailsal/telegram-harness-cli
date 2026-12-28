import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CodexTmuxAdapter } from "../../src/adapters/codex-tmux/index.js";
import { SessionEndedError } from "../../src/adapters/contract.js";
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
function previousPane(alive: boolean) {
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
  vi.spyOn(CodexTmuxAdapter, "restore").mockResolvedValue(previous);
  return terminate;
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
