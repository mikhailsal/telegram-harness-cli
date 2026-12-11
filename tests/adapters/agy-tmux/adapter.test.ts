import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  AgyTmuxAdapter,
  type AgyTmuxOptions,
} from "../../../src/adapters/agy-tmux/index.ts";
import * as identity from "../../../src/adapters/agy-tmux/identity.ts";
import type { Submission } from "../../../src/adapters/agy-tmux/submission.ts";
import { TmuxRunner } from "../../../src/adapters/tmux-runner.ts";

const conversation = "36ef532a-553a-437d-8911-f8aa0298082b";
const native = "/native/agy";
const pane = { paneId: "%0", pid: "145", startTime: "999", executable: native };
const border = "─".repeat(120);
function frame(hint: string, draft = ""): string {
  const lines = draft.split("\n");
  const [first, ...rest] = lines;
  const suffix = `${hint}      auto · Gemini 4 Neon · high`;
  return [
    border,
    first ? `> ${first}` : ">",
    ...rest.map((line) => `  ${line}`),
    border,
    suffix,
    "",
  ].join("\n");
}
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "thc-agy-tmux-adapter-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

type FixtureOutcome = "input" | "answer" | "canceled";
const results = {
  input: [],
  answer: [
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      content: "verified answer",
    },
  ],
  canceled: [
    { step_index: 1, type: "GENERIC", source: "MODEL", status: "CANCELED" },
  ],
};
function transcriptPath(): string {
  return join(
    root,
    conversation,
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );
}
async function writeTranscript(
  saved: Submission | undefined,
  status: FixtureOutcome,
): Promise<void> {
  if (!saved)
    throw new Error("Submission was not made durable before native input");
  const path = transcriptPath();
  await mkdir(dirname(path), { recursive: true });
  const input = {
    step_index: 0,
    type: "USER_INPUT",
    source: "USER_EXPLICIT",
    status: "DONE",
    content: `<USER_REQUEST>\n${saved.envelope}\n</USER_REQUEST>`,
  };
  await writeFile(
    path,
    [input, ...results[status]].map((step) => JSON.stringify(step)).join("\n") +
      "\n",
  );
}

function makeOptions(
  saveSubmission: AgyTmuxOptions["saveSubmission"],
): AgyTmuxOptions {
  return {
    cwd: root,
    executable: native,
    root,
    env: { HOME: root },
    ackMs: 250,
    pollMs: 1,
    saveDescriptor: vi.fn(),
    saveSubmission,
  };
}
function fakePane() {
  let currentScreen = frame("? for shortcuts");
  let saved: Submission | undefined;
  const start = vi.spyOn(TmuxRunner.prototype, "start").mockResolvedValue(pane);
  const currentProcess = vi
    .spyOn(identity, "liveProcess")
    .mockResolvedValue(true);
  vi.spyOn(identity, "guardLaunch").mockResolvedValue();
  vi.spyOn(TmuxRunner.prototype, "guardWorkspace").mockResolvedValue();
  const run = vi.spyOn(TmuxRunner.prototype, "run").mockResolvedValue("");
  vi.spyOn(TmuxRunner.prototype, "capture").mockImplementation(() =>
    Promise.resolve(currentScreen),
  );
  const paste = vi
    .spyOn(TmuxRunner.prototype, "paste")
    .mockImplementation((_pane, draft) => {
      expect(saved?.envelope).toBe(draft);
      currentScreen = frame("", draft);
      return Promise.resolve();
    });
  const options = makeOptions((submission) => {
    saved = submission;
  });
  const write = (status: FixtureOutcome) => writeTranscript(saved, status);
  const key = vi
    .spyOn(TmuxRunner.prototype, "key")
    .mockImplementation(async () => {
      currentScreen = frame("esc to cancel");
      await write("input");
    });
  return {
    options,
    start,
    key,
    paste,
    currentProcess,
    run,
    write,
    screen: (next: string) => {
      currentScreen = next;
    },
    saved: () => saved,
  };
}

it("reattaches to a live pane, waits for final stability and delivers the persisted answer after another restart", async () => {
  const fixture = fakePane();
  const first = new AgyTmuxAdapter(fixture.options);
  const { id } = await first.newSession();
  expect(
    await first.submit({ correlationId: "initial", text: "hello\nworld" }),
  ).toEqual({ turnId: "initial" });
  expect(first.snapshot()).toMatchObject({ sessionId: id, conversation });
  expect(fixture.key).toHaveBeenCalledExactlyOnceWith(pane, "Enter");
  expect(fixture.start).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      argv: [native, "--mode", "auto"],
      ignoreUserConfig: true,
    }),
  );
  await first.close();
  const resumed = new AgyTmuxAdapter(
    fixture.options,
    first.snapshot(),
    fixture.saved(),
  );
  expect(await resumed.reconcile()).toMatchObject([
    { kind: "input", correlationId: "initial" },
  ]);
  await fixture.write("answer");
  expect(await resumed.reconcile()).toEqual([]);
  fixture.screen(frame("? for shortcuts"));
  expect(await resumed.reconcile()).toEqual([]);
  const completed = await resumed.reconcile();
  expect(completed).toMatchObject([
    { kind: "output", text: "verified answer" },
    { kind: "turn-completed" },
  ]);
  await resumed.close();
  fixture.currentProcess.mockResolvedValue(false);
  const replay = new AgyTmuxAdapter(
    fixture.options,
    resumed.snapshot(),
    fixture.saved(),
  );
  expect((await replay.reconcile()).slice(1)).toEqual(completed);
  expect(fixture.start).toHaveBeenLastCalledWith(
    expect.objectContaining({
      argv: [native, "--mode", "auto", "--conversation", conversation],
    }),
  );
  expect(fixture.key).toHaveBeenCalledTimes(1);
});

it("reopens a confirmed dead pane and reports cancellation without replaying or emitting partial output", async () => {
  const fixture = fakePane();
  const first = new AgyTmuxAdapter(fixture.options);
  await first.newSession();
  await first.submit({ correlationId: "cancelled", text: "do some work" });
  await fixture.write("canceled");
  fixture.currentProcess.mockResolvedValue(false);
  const reopened = new AgyTmuxAdapter(
    fixture.options,
    first.snapshot(),
    fixture.saved(),
  );
  expect(await reopened.reconcile()).toMatchObject([
    { kind: "input" },
    { kind: "turn-completed", outcome: "interrupted" },
  ]);
  expect(reopened.snapshot().server).not.toBe(first.snapshot().server);
  expect(fixture.key).toHaveBeenCalledTimes(1);
});

it("offers a read-only attach and never sends keys into a pane with a writable client", async () => {
  const fixture = fakePane();
  const options = { ...fixture.options, ackMs: 3 };
  const adapter = new AgyTmuxAdapter(options);
  await adapter.newSession();
  expect((await adapter.attach()).args).toContain("-r");
  fixture.run.mockResolvedValue("focused\n");
  await expect(
    adapter.submit({ correlationId: "blocked", text: "not sent" }),
  ).rejects.toThrow("composer");
  expect(fixture.paste).not.toHaveBeenCalled();
  expect(fixture.key).not.toHaveBeenCalled();
});

it("fences initialization and tears down only an owned pane", async () => {
  const fixture = fakePane();
  const adapter = new AgyTmuxAdapter(fixture.options);
  expect(() => adapter.snapshot()).toThrow("not initialized");
  fixture.start.mockRejectedValueOnce(new Error("launch failed"));
  await expect(adapter.newSession()).rejects.toThrow("launch failed");
  expect(fixture.run).toHaveBeenCalledWith("kill-server");
  await adapter.newSession();
  await expect(adapter.newSession()).rejects.toThrow("already initialized");
  await expect(adapter.approve()).rejects.toThrow("approve");
  await expect(adapter.interrupt()).rejects.toThrow("interrupt");
  await adapter.terminate();
  expect(fixture.run).toHaveBeenLastCalledWith("kill-server");
});

it("submits a follow-up against a bound transcript and refuses to replay an unconfirmed Enter", async () => {
  const fixture = fakePane();
  const adapter = new AgyTmuxAdapter(fixture.options);
  await adapter.newSession();
  await adapter.submit({ correlationId: "first", text: "first" });
  await expect(
    adapter.submit({ correlationId: "busy", text: "not sent" }),
  ).rejects.toThrow("in flight");
  await fixture.write("canceled");
  fixture.screen(frame("? for shortcuts"));
  await adapter.reconcile();
  expect(await adapter.reconcile()).toEqual([
    {
      kind: "turn-completed",
      sessionId: adapter.snapshot().sessionId,
      turnId: "first",
      correlationId: "first",
      cursor: "first/turn-completed",
      outcome: "interrupted",
    },
  ]);
  expect(await adapter.pendingState()).toBe("none");
  await expect(
    adapter.submit({ correlationId: "control", text: "control\u0007" }),
  ).rejects.toThrow("control characters");
  fixture.key.mockImplementationOnce(() => {
    fixture.screen(frame("? for shortcuts"));
    return Promise.resolve();
  });
  await expect(
    adapter.submit({ correlationId: "unconfirmed", text: "second" }),
  ).rejects.toThrow("will not be replayed");
  expect(fixture.saved()?.before?.index).toBe(1);
  expect(await adapter.pendingState()).toBe("some");
  expect(await adapter.reconcile()).toEqual([]);
  expect(fixture.key).toHaveBeenCalledTimes(2);
});

it("streams transcript events from a surviving pane without new native input", async () => {
  const fixture = fakePane();
  const adapter = new AgyTmuxAdapter(fixture.options);
  await adapter.newSession();
  await adapter.submit({ correlationId: "watch", text: "run" });
  await fixture.write("answer");
  fixture.screen(frame("? for shortcuts"));
  const events = [];
  for await (const event of adapter.observe()) {
    events.push(event);
    if (event.kind === "turn-completed") await adapter.close();
  }
  expect(events.map((event) => event.kind)).toEqual([
    "input",
    "output",
    "turn-completed",
  ]);
  expect(fixture.key).toHaveBeenCalledTimes(1);
});

it("replays interruption if a second crash follows persistence of the replacement pane", async () => {
  const fixture = fakePane();
  const original = new AgyTmuxAdapter(fixture.options);
  await original.newSession();
  await original.submit({ correlationId: "crashed", text: "run a tool" });
  fixture.currentProcess.mockResolvedValueOnce(false);
  const restarting = new AgyTmuxAdapter(
    fixture.options,
    original.snapshot(),
    fixture.saved(),
  );
  const events = await restarting.reconcile();
  expect(events).toContainEqual(
    expect.objectContaining({ kind: "turn-completed", outcome: "interrupted" }),
  );
  expect(fixture.saved()?.interrupted).toBe(true);
  // The replacement descriptor was persisted, but the caller did not apply events.
  const retry = new AgyTmuxAdapter(
    fixture.options,
    restarting.snapshot(),
    fixture.saved(),
  );
  expect(await retry.reconcile()).toEqual(
    events.filter((event) => event.kind !== "input"),
  );
  expect(fixture.start).toHaveBeenCalledTimes(2);
  expect(fixture.key).toHaveBeenCalledTimes(1);
});

it.each(["paste", "enter"] as const)(
  "discards an owned draft left at %s without submitting it",
  async (phase) => {
    const fixture = fakePane();
    const adapter = new AgyTmuxAdapter(fixture.options);
    const { id } = await adapter.newSession();
    const envelope = "[THC message marker]\n\nmultiline draft";
    const saved = { ...adapter.snapshot(), draft: { phase, envelope } };
    const sent = { sessionId: id, correlationId: "draft", envelope };
    fixture.screen(
      phase === "paste" ? "partial and clipped frame" : frame("", envelope),
    );
    fixture.currentProcess
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const reopened = new AgyTmuxAdapter(fixture.options, saved, sent);
    expect(await reopened.reconcile()).toMatchObject([
      { outcome: "interrupted", correlationId: "draft" },
    ]);
    expect(fixture.run).toHaveBeenCalledWith("kill-server");
    expect(fixture.key).not.toHaveBeenCalled();
    expect(reopened.snapshot()).not.toHaveProperty("draft");
    fixture.screen(frame("? for shortcuts"));
    await expect(
      reopened.submit({ correlationId: "next", text: "new request" }),
    ).resolves.toEqual({ turnId: "next" });
    expect(fixture.key).toHaveBeenCalledTimes(1);
  },
);

it("interrupts a turn after stable transcript divergence and does not reuse that history", async () => {
  const fixture = fakePane();
  const adapter = new AgyTmuxAdapter(fixture.options);
  await adapter.newSession();
  await adapter.submit({ correlationId: "compacted", text: "do work" });
  const oldSession = adapter.snapshot().sessionId;
  const original = await readFile(transcriptPath(), "utf8");
  await writeFile(
    transcriptPath(),
    original.replace("do work", "compacted tail"),
  );
  fixture.currentProcess
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(false);
  expect(await adapter.reconcile()).toMatchObject([
    {
      kind: "turn-completed",
      outcome: "interrupted",
      correlationId: "compacted",
    },
  ]);
  expect(fixture.saved()?.interrupted).toBe(true);
  expect(adapter.snapshot()).toMatchObject({
    sessionId: oldSession,
    existing: [conversation],
  });
  expect(adapter.snapshot()).not.toHaveProperty("conversation");
  expect(fixture.start).toHaveBeenLastCalledWith(
    expect.objectContaining({ argv: [native, "--mode", "auto"] }),
  );
  expect(fixture.key).toHaveBeenCalledTimes(1);
});
