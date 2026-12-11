import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgyTmuxAdapter } from "../../src/adapters/agy-tmux/index.ts";
import { TmuxRunner } from "../../src/adapters/tmux-runner.ts";
import { parseConfig } from "../../src/core/config.ts";
import { agyTmuxHarness } from "../../src/harnesses/agy-tmux.ts";
import { openStore } from "../../src/store/index.ts";

let directory: string;
let store: ReturnType<typeof openStore>;
const config = parseConfig({
  harness: "agy",
  agy: { adapter: "tmux", executable: process.execPath },
  sandbox: "danger-full-access",
  token: { env: "THC_FIXTURE_TOKEN" },
  allowlist: [1],
});
const pane = {
  paneId: "%0",
  pid: "2147483647",
  startTime: "999",
  executable: await realpath(process.execPath),
};
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "thc-agy-harness-"));
  store = openStore(join(directory, "store.db"));
  vi.stubEnv("HOME", directory);
  vi.stubEnv("THC_FIXTURE_TOKEN", "fixture-only");
  vi.spyOn(TmuxRunner.prototype, "start").mockResolvedValue(pane);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  store.close();
  await rm(directory, { force: true, recursive: true });
});
function context() {
  return { directory, config, store };
}
function active(id: string): void {
  const createdAt = new Date(0).toISOString();
  store.putEntity({ id: "entity", directory, botId: "1", createdAt });
  store.createTurn({ id, entityId: "entity", source: "telegram", createdAt });
  if (!store.transitionTurn(id, "queued", "submitting"))
    throw new Error("Expected a submitting turn");
}
function asTmux(adapter: unknown): AgyTmuxAdapter {
  if (!(adapter instanceof AgyTmuxAdapter))
    throw new Error("Expected tmux adapter");
  return adapter;
}
it("persists the native descriptor and restores a pending submission without writing terminal keys", async () => {
  const first = asTmux(await agyTmuxHarness.open(context()));
  const session = await first.newSession();
  const description = agyTmuxHarness.describe(first, session.id);
  agyTmuxHarness.persist(first, store, session.id);
  expect(store.getCursor("adapter-descriptor")).toBe(description);
  expect(agyTmuxHarness.externalId(description)).toBe(session.id);
  active("pending");
  store.setCursor(
    "agy-tmux-submission/pending",
    JSON.stringify({
      sessionId: session.id,
      correlationId: "pending",
      envelope: "marked-input",
    }),
  );
  const reopened = await agyTmuxHarness.open(context());
  const input = vi.spyOn(TmuxRunner.prototype, "key");
  expect(await reopened.pendingState?.()).toBe("some");
  expect(await reopened.reconcile()).toMatchObject([
    { outcome: "interrupted", correlationId: "pending" },
  ]);
  expect(input).not.toHaveBeenCalled();
  await agyTmuxHarness.terminate(reopened);
});

it("refuses data from a different pane or bridge turn instead of reusing it", async () => {
  const first = asTmux(await agyTmuxHarness.fresh(context()));
  const session = await first.newSession();
  const saved = first.snapshot();
  store.setCursor(
    "adapter-descriptor",
    JSON.stringify({ ...saved, cwd: "/different-project" }),
  );
  await expect(agyTmuxHarness.open(context())).rejects.toThrow(
    "does not match this project",
  );
  agyTmuxHarness.persist(first, store, session.id);
  active("pending");
  expect(asTmux(await agyTmuxHarness.open(context())).snapshot()).toEqual(
    saved,
  );
  store.setCursor(
    "agy-tmux-submission/pending",
    JSON.stringify({
      sessionId: session.id,
      correlationId: "other",
      envelope: "marked-input",
    }),
  );
  await expect(agyTmuxHarness.open(context())).rejects.toThrow(
    "identity does not match",
  );
});

it("rejects an executable wrapper rather than considering it an owned native pane", async () => {
  const path = join(directory, "bin", "agy");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  await expect(
    agyTmuxHarness.fresh({
      ...context(),
      config: { ...config, agy: { ...config.agy, executable: path } },
    }),
  ).rejects.toThrow("native agy executable");
});

function frame(border: string, envelope: string): string {
  return [
    border,
    envelope ? `> ${envelope.replaceAll("\n", "\n  ")}` : ">",
    border,
    `${envelope ? "" : "? for shortcuts"}      auto · Gemini 4 Neon · high`,
    "",
  ].join("\n");
}
async function saveInput(file: string, envelope: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      status: "DONE",
      content: `<USER_REQUEST>\n${envelope}\n</USER_REQUEST>`,
    }) + "\n",
  );
}
it("stores a unique submission and conversation binding after guarded native input", async () => {
  const adapter = asTmux(await agyTmuxHarness.open(context()));
  await adapter.newSession();
  active("message");
  const border = "─".repeat(100);
  let envelope = "";
  vi.spyOn(TmuxRunner.prototype, "guardWorkspace").mockResolvedValue();
  vi.spyOn(TmuxRunner.prototype, "run").mockResolvedValue("");
  vi.spyOn(TmuxRunner.prototype, "capture").mockImplementation(() =>
    Promise.resolve(frame(border, envelope)),
  );
  vi.spyOn(TmuxRunner.prototype, "paste").mockImplementation((_pane, draft) => {
    expect(store.getCursor("agy-tmux-submission/message")).toContain("message");
    expect(store.getCursor("agy-tmux-submission/message")).toContain("hello");
    envelope = draft;
    return Promise.resolve();
  });
  const conversation = "36ef532a-553a-437d-8911-f8aa0298082b";
  const file = join(
    directory,
    ".gemini",
    "antigravity-cli",
    "brain",
    conversation,
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );
  vi.spyOn(TmuxRunner.prototype, "key").mockImplementation(() =>
    saveInput(file, envelope),
  );
  expect(
    await adapter.submit({ correlationId: "message", text: "hello" }),
  ).toEqual({ turnId: "message" });
  expect(store.getCursor("adapter-descriptor")).toContain(conversation);
});
