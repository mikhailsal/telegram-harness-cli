import { chmod, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  CompactRejectedError,
  NothingToCompactError,
} from "../../../src/adapters/contract.js";
import { recoverFreehandOwner } from "../../../src/harnesses/freehand.js";
import type { Store } from "../../../src/store/index.js";
import { answer, sessionConfig, setup } from "./fixture.js";

vi.mock(import("../../../src/adapters/claudecode/scope.js"), () => ({
  scopedClaudeCommand: (_: string, command: string, args: string[]) => ({
    command,
    args,
  }),
  confirmClaudeScope: () => Promise.resolve(),
  claudeScopeExited: () => Promise.resolve(true),
  stopClaudeScope: () => Promise.resolve(),
}));

async function longSession() {
  const fixture = await setup();
  const chat = await fixture.open();
  const { id } = answer(await chat.turn("long"));
  const path = join(fixture.home, "sessions", id);
  return { ...fixture, chat, id, path };
}

function savedSetting(store: Store): unknown {
  return JSON.parse(store.getCursor("freehand-compaction") ?? "");
}

it("compacts through Freehand's own threshold and restores the setting", async () => {
  const { chat, home, id, path, store } = await longSession();
  await chat.adapter.compact?.({ model: "beta", effort: "high" });
  const event = await chat.completed();
  expect(event.outcome).toBe("completed");
  expect(event.text).toBeUndefined();
  expect(event.correlationId).toBeUndefined();
  expect(chat.seen.slice(-3)).toMatchObject([
    { kind: "turn-started", turnId: event.turnId },
    { kind: "progress", progress: { kind: "compacting" } },
    { kind: "turn-completed" },
  ]);
  const args = await readFile(join(home, "compaction-args.json"), "utf8");
  expect(JSON.parse(args)).toEqual([
    "-p",
    "-",
    "--json",
    "--resume",
    id,
    "--model",
    "beta",
    "--effort",
    "high",
  ]);
  expect(await sessionConfig(home, id)).toEqual({
    model: "alpha",
    reasoning_effort: "low",
  });
  expect((await stat(join(path, "config.json"))).mode & 0o777).toBe(0o640);
  expect(savedSetting(store)).toHaveProperty("restored", true);
  expect(answer(await chat.turn("next")).resumed).toBe(true);
});

it("keeps the compaction setting the user already had", async () => {
  const { chat, home, id, path } = await longSession();
  const compaction = { enabled: false };
  const before = { ...(await sessionConfig(home, id)), compaction };
  await writeFile(join(path, "config.json"), JSON.stringify(before));
  await chat.adapter.compact?.();
  expect(await chat.completed()).toMatchObject({ outcome: "completed" });
  expect(await sessionConfig(home, id)).toEqual(before);
});

it("does not pay for a run when there is nothing old enough to compact", async () => {
  const { open, home } = await setup();
  const chat = await open();
  await expect(chat.adapter.compact?.()).rejects.toThrow(NothingToCompactError);
  const { id } = answer(await chat.turn("short"));
  await expect(chat.adapter.compact?.()).rejects.toThrow(NothingToCompactError);
  await rm(join(home, "sessions", id, "transcript.json"));
  await expect(chat.adapter.compact?.()).rejects.toThrow(NothingToCompactError);
});

it.each([
  ["failed", "the summary request failed"],
  ["none", "Freehand found nothing old enough to compact"],
  ["restored", "Restored the original"],
])("reports a compaction that did not happen: %s", async (mode, failure) => {
  const { chat, home, id } = await longSession();
  await writeFile(join(home, "compaction-mode"), mode);
  await chat.adapter.compact?.();
  const event = await chat.completed();
  expect(event).toMatchObject({ outcome: "failed", errorCode: "other" });
  expect(event.failure).toContain(failure);
  expect(await sessionConfig(home, id)).not.toHaveProperty("compaction");
});

it("rejects compaction during a turn and restores the setting once it has begun", async () => {
  const { chat, home, id } = await longSession();
  const turnId = await chat.submit("hold");
  await expect(chat.adapter.compact?.()).rejects.toThrow(CompactRejectedError);
  await chat.toolPid();
  await chat.adapter.interrupt(turnId);
  await chat.completed();

  await writeFile(join(home, "compaction-mode"), "hold");
  await chat.adapter.compact?.();
  const { turnId: compacting } = await chat.receive(
    ({ kind }) => kind === "turn-started",
  );
  // Only a run that read the forced threshold writes this file.
  await vi.waitFor(() => readFile(join(home, "compaction-args.json")));
  await vi.waitFor(async () => {
    expect(await sessionConfig(home, id)).not.toHaveProperty("compaction");
  });
  expect(await chat.adapter.pendingState?.()).toBe("some");
  await chat.adapter.interrupt(compacting ?? "");
  expect(await chat.completed()).toMatchObject({ outcome: "interrupted" });
  expect(await sessionConfig(home, id)).not.toHaveProperty("compaction");
});

it("removes the forced setting that a terminal wrote back", async () => {
  const { chat, home, id, path } = await longSession();
  await chat.adapter.compact?.();
  expect(await chat.completed()).toMatchObject({ outcome: "completed" });
  const stale = {
    ...(await sessionConfig(home, id)),
    model: "gamma",
    compaction: { enabled: true, threshold_tokens: 1 },
  };
  await writeFile(join(path, "config.json"), JSON.stringify(stale));
  // With the forced threshold this turn would compact instead of answering.
  expect(answer(await chat.turn("next")).resumed).toBe(true);
  expect(await sessionConfig(home, id)).toEqual({
    model: "gamma",
    reasoning_effort: "low",
  });
});

it("restores the setting a crashed bridge left in the session", async () => {
  const { home, id, path, store } = await longSession();
  const file = join(path, "config.json");
  const original = await sessionConfig(home, id);
  const forced = { enabled: true, threshold_tokens: 1 };
  const crash = async (compaction: unknown) => {
    await writeFile(file, JSON.stringify({ ...original, compaction }));
    store.setCursor("freehand-compaction", JSON.stringify({ path: file }));
  };
  await crash(forced);
  await recoverFreehandOwner(store);
  expect(await sessionConfig(home, id)).toEqual(original);

  await crash({ enabled: false });
  await recoverFreehandOwner(store);
  expect(await sessionConfig(home, id)).toHaveProperty("compaction", {
    enabled: false,
  });

  for (const damaged of ["{", "[]"]) {
    await crash(forced);
    await writeFile(file, damaged);
    await recoverFreehandOwner(store);
    expect(savedSetting(store)).toHaveProperty("restored", true);
  }

  await crash(forced);
  await rm(path, { recursive: true });
  await recoverFreehandOwner(store);
  expect(savedSetting(store)).toHaveProperty("restored", true);
});

it("does not let an older conversation hold up the next task", async () => {
  const { chat, directory, store } = await longSession();
  // Reading a folder as a file fails, but not as a missing file.
  const unreadable = (extra: object) => {
    const record = JSON.stringify({ path: directory, ...extra });
    store.setCursor("freehand-compaction", record);
  };
  unreadable({ restored: true });
  expect(answer(await chat.turn("next")).resumed).toBe(true);
  unreadable({});
  await expect(recoverFreehandOwner(store)).rejects.toThrow("EISDIR");
});

it("reports a session file that cannot be read or replaced", async () => {
  const { chat, path } = await longSession();
  await writeFile(join(path, "transcript.json"), "{");
  await expect(chat.adapter.compact?.()).rejects.toThrow(SyntaxError);
  await writeFile(
    join(path, "transcript.json"),
    JSON.stringify([
      { type: "input_image", data: "x" },
      { content: ["x".repeat(90_000), 1, null] },
    ]),
  );
  await chmod(path, 0o500);
  try {
    await chat.adapter.compact?.();
    expect(await chat.completed()).toMatchObject({
      outcome: "failed",
      errorCode: "processFailed",
      diagnostics: { stage: "launch", errno: "EACCES" },
    });
  } finally {
    await chmod(path, 0o700);
  }
  expect(await readFile(join(path, "config.json"), "utf8")).not.toContain(
    "threshold_tokens",
  );
});
