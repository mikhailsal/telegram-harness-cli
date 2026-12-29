import {
  appendFile,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionEndedError } from "../../../src/adapters/contract.ts";
import {
  CodexTmuxAdapter,
  type TmuxDescriptor,
  type TmuxOptions,
} from "../../../src/adapters/codex-tmux/index.ts";
import * as paneProcess from "../../../src/adapters/pane-process.ts";
import { TmuxRunner } from "../../../src/adapters/tmux-runner.ts";

const next = {
  paneId: "%0",
  pid: "77",
  executable: "/codex",
  startTime: "5",
};
let home: string;
let saveDescriptor: ReturnType<typeof vi.fn<(saved: TmuxDescriptor) => void>>;
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "thc-reopen-")));
  saveDescriptor = vi.fn();
  vi.spyOn(paneProcess, "liveProcess").mockResolvedValue(false);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});
const options = (): TmuxOptions => ({
  cwd: home,
  codexHome: home,
  executable: "/codex",
  sandbox: "read-only",
  persistSubmission: () => Promise.resolve(),
  saveDescriptor,
  pollMs: 1,
});
function descriptor(): TmuxDescriptor {
  return {
    server: "thc-12345678-1234-1234-1234-123456789abc",
    localId: "local",
    identity: { ...next, pid: "42", executable: "/old/codex" },
    cwd: home,
    threadId: "",
    rolloutPath: "",
    cursor: 0,
    startedAt: Date.now(),
    originator: "thc-87654321-1234-1234-1234-123456789abc",
  };
}
const started = { type: "task_started", turn_id: "turn-1" };
const line = (type: string, payload: object): string =>
  JSON.stringify({ type, payload }) + "\n";
async function rollout(saved: TmuxDescriptor): Promise<string> {
  const day = new Date(saved.startedAt).toISOString().slice(0, 10);
  const directory = join(home, "sessions", day.replaceAll("-", "/"));
  await mkdir(directory, { recursive: true });
  const path = join(directory, "rollout.jsonl");
  const { originator } = saved;
  await writeFile(
    path,
    line("session_meta", {
      id: "thread-1",
      cwd: home,
      source: "cli",
      originator,
    }) + line("event_msg", started),
  );
  return path;
}

it("continues the saved thread in a new pane and saves the new pane", async () => {
  const start = vi.spyOn(TmuxRunner.prototype, "start").mockResolvedValue(next);
  const saved = descriptor();
  const rolloutPath = await rollout(saved);
  const known = { ...saved, threadId: "thread-1", rolloutPath, cursor: 10 };
  const adapter = await CodexTmuxAdapter.restore(options(), known, []);
  expect(await adapter.reopen()).toBe(true);
  expect(start.mock.calls[0]?.[0].argv.slice(-2)).toEqual([
    "resume",
    "thread-1",
  ]);
  const reopened = adapter.snapshot();
  expect(reopened).toEqual({
    ...known,
    server: adapter.server,
    identity: next,
  });
  expect(adapter.server).not.toBe(saved.server);
  expect(saveDescriptor.mock.calls).toEqual([[reopened]]);
  await adapter.close();
});
it("finds a thread that started just before the pane ended", async () => {
  const start = vi.spyOn(TmuxRunner.prototype, "start").mockResolvedValue(next);
  const saved = descriptor();
  const rolloutPath = await rollout(saved);
  const adapter = await CodexTmuxAdapter.restore(options(), saved, []);
  await adapter.reopen();
  expect(start.mock.calls[0]?.[0].argv).toContain("thread-1");
  expect(adapter.getThreadIdentity()).toEqual({
    threadId: "thread-1",
    rolloutPath,
  });
  await adapter.close();
});
it("starts an empty session again when it had no conversation yet", async () => {
  const start = vi.spyOn(TmuxRunner.prototype, "start").mockResolvedValue(next);
  const saved = descriptor();
  const adapter = await CodexTmuxAdapter.restore(options(), saved, []);
  expect(await adapter.reopen()).toBe(true);
  expect(start.mock.calls[0]?.[0].argv).not.toContain("resume");
  expect(adapter.snapshot()).toMatchObject({ localId: "local", threadId: "" });
  expect(adapter.snapshot().originator).not.toBe(saved.originator);
  await adapter.close();
});
it("ends a session whose conversation Codex no longer has", async () => {
  const start = vi.spyOn(TmuxRunner.prototype, "start");
  const saved = {
    ...descriptor(),
    threadId: "thread-1",
    rolloutPath: join(home, "sessions", "gone.jsonl"),
  };
  await mkdir(join(home, "sessions"));
  const adapter = await CodexTmuxAdapter.restore(options(), saved, []);
  await expect(adapter.reopen()).rejects.toBeInstanceOf(SessionEndedError);
  expect(start).not.toHaveBeenCalled();
  await adapter.close();
});
it("keeps a pane that still runs and reports one that exits", async () => {
  const start = vi.spyOn(TmuxRunner.prototype, "start").mockResolvedValue(next);
  const adapter = new CodexTmuxAdapter(options());
  await adapter.newSession();
  const live = vi.spyOn(paneProcess, "liveProcess").mockResolvedValue(true);
  expect(await adapter.reopen()).toBe(false);
  expect(start).toHaveBeenCalledTimes(1);
  expect(saveDescriptor).not.toHaveBeenCalled();
  live.mockResolvedValue(false);
  const events = adapter.observe()[Symbol.asyncIterator]();
  await expect(events.next()).rejects.toThrow("pane has exited");
  await adapter.close();
});
it("reads from the saved position after the bridge itself closed a turn", async () => {
  const saved = descriptor();
  const rolloutPath = await rollout(saved);
  const adapter = await CodexTmuxAdapter.restore(
    options(),
    {
      ...saved,
      threadId: "thread-1",
      rolloutPath,
      cursor: (await stat(rolloutPath)).size,
    },
    [],
  );
  await appendFile(
    rolloutPath,
    line("event_msg", { ...started, turn_id: "turn-2" }),
  );
  const events = await adapter.reconcile("lost/turn");
  expect(events.map((event) => event.turnId)).toEqual(["turn-2"]);
  await adapter.close();
});
