import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProtocolAdapter } from "../../src/adapters/codex-protocol/index.js";
import { CodexTmuxAdapter } from "../../src/adapters/codex-tmux/index.js";
import {
  createFreshAdapter,
  persistAdapter,
  probeAdapterSearch,
} from "../../src/core/adapter.js";
import { parseConfig } from "../../src/core/config.js";
import {
  pendingSubmissions,
  submissionSaver,
} from "../../src/harnesses/codex-adapters.js";
import { openStore, type Store } from "../../src/store/index.js";

let directory: string;
let store: Store;
const at = "2026-10-31T10:00:00Z";
const tmuxDescriptor = {
  server: "thc-x",
  localId: "local",
  identity: { paneId: "%1", pid: "1", executable: "codex", startTime: "1" },
  cwd: "/work",
  threadId: "thread",
  rolloutPath: "/work/rollout.jsonl",
  cursor: 0,
  startedAt: 1,
  originator: "thc",
};
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "thc-codex-harness-"));
  store = openStore(join(directory, "db"));
  store.putEntity({ id: "e", directory, botId: "1", createdAt: at });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  store.close();
  rmSync(directory, { recursive: true, force: true });
});
function configuration(adapter: "protocol" | "tmux") {
  return parseConfig({
    token: { env: "THC_TEST_BOT_TOKEN" },
    allowlist: [1],
    sandbox: "workspace-write",
    codex: {
      adapter,
      executable: process.execPath,
      socket: join(directory, "missing.sock"),
    },
  });
}

it("keeps tmux submissions of unfinished turns across a restart", async () => {
  store.createTurn({
    id: "t",
    entityId: "e",
    source: "telegram",
    createdAt: at,
  });
  store.createTurn({
    id: "u",
    entityId: "e",
    source: "telegram",
    createdAt: at,
  });
  await submissionSaver(store)({ correlationId: "t", envelope: "<m>" });
  // protects=a restarted tmux adapter still knows which echo belongs to which turn; fails_when=a saved submission is lost or another turn's is invented; no_claim=none beyond protects
  expect(pendingSubmissions(store)).toEqual([
    { correlationId: "t", envelope: "<m>" },
  ]);
});

it("saves the tmux pane descriptor and builds protocol adapters with unfinished turns", async () => {
  vi.stubEnv("THC_TEST_BOT_TOKEN", "fixture-token");
  vi.stubEnv("THC_TEST_KEEP", "preserved");
  vi.spyOn(CodexTmuxAdapter.prototype, "snapshot").mockReturnValue(
    tmuxDescriptor,
  );
  const tmux = await createFreshAdapter(
    directory,
    configuration("tmux"),
    store,
  );
  expect(tmux).toHaveProperty("options.env.THC_TEST_KEEP", "preserved");
  expect(tmux).not.toHaveProperty("options.env.THC_TEST_BOT_TOKEN");
  persistAdapter(tmux, configuration("tmux"), store);
  // protects=the tmux descriptor is saved in the format restore reads; fails_when=the saved kind or pane identity changes; no_claim=a live tmux pane
  expect(JSON.parse(store.getCursor("adapter-descriptor") ?? "")).toEqual({
    kind: "tmux",
    descriptor: tmuxDescriptor,
  });
  await tmux.close();
  store.createTurn({
    id: "t",
    entityId: "e",
    source: "telegram",
    createdAt: at,
  });
  store.transitionTurn("t", "queued", "submitting", {});
  const protocol = await createFreshAdapter(
    directory,
    configuration("protocol"),
    store,
  );
  expect(protocol).toBeInstanceOf(ProtocolAdapter);
  await protocol.close();
});

it("runs the doctor search probe in the Codex sandbox and refuses it in tmux", async () => {
  vi.stubEnv("THC_TEST_BOT_TOKEN", "fixture-token");
  vi.stubEnv("THC_TEST_KEEP", "preserved");
  vi.spyOn(ProtocolAdapter.prototype, "reconcile").mockResolvedValue([]);
  const exec = vi
    .spyOn(ProtocolAdapter.prototype, "commandExec")
    .mockResolvedValue({ exitCode: 0, stdout: "ok", stderr: "" });
  store.setCursor(
    "adapter-descriptor",
    JSON.stringify({ kind: "protocol", sessionId: "thread" }),
  );
  // protects=the probe runs `thc search` in the project under the configured sandbox; fails_when=the command, folder or sandbox changes; no_claim=a real Codex daemon
  await expect(
    probeAdapterSearch(directory, configuration("protocol"), store),
  ).resolves.toEqual({ exitCode: 0, stdout: "ok", stderr: "" });
  const [command, options] = exec.mock.calls[0] ?? [];
  expect(command?.at(-1)).toContain("thc search __thc_doctor_probe__");
  expect(options).toMatchObject({
    cwd: directory,
    env: { THC_TEST_BOT_TOKEN: null, THC_TEST_KEEP: "preserved" },
    sandboxPolicy: { type: "workspaceWrite" },
  });
  vi.spyOn(CodexTmuxAdapter.prototype, "reconcile").mockResolvedValue([]);
  store.setCursor(
    "adapter-descriptor",
    JSON.stringify({ kind: "tmux", descriptor: tmuxDescriptor }),
  );
  vi.spyOn(CodexTmuxAdapter, "restore").mockImplementation((options) =>
    Promise.resolve(new CodexTmuxAdapter(options)),
  );
  await expect(
    probeAdapterSearch(directory, configuration("tmux"), store),
  ).rejects.toThrow(/cannot execute a search probe/);
});
