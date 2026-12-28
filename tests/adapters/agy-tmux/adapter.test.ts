import { readFile, writeFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import * as history from "../../../src/adapters/agy-tmux/transcript.ts";
import { AgyTmuxAdapter } from "../../../src/adapters/agy-tmux/index.ts";
import * as paneProcess from "../../../src/adapters/pane-process.ts";
import {
  conversation,
  fakePane,
  frame,
  native,
  pane,
  transcriptPath,
} from "./pane.fixture.ts";

it("reattaches to a live pane, waits for final stability and delivers the persisted answer after another restart", async () => {
  const fixture = fakePane();
  const first = new AgyTmuxAdapter(fixture.options);
  const { id } = await first.newSession();
  expect(
    await first.submit({ correlationId: "initial", text: "hello\nworld" }),
  ).toEqual({ turnId: "initial" });
  expect(first.snapshot()).toMatchObject({ sessionId: id, conversation });
  expect(fixture.key).toHaveBeenCalledExactlyOnceWith(
    pane,
    "Enter",
    expect.any(Function),
  );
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

it("treats a pane that the service stop already ended as terminated", async () => {
  const fixture = fakePane();
  const adapter = new AgyTmuxAdapter(fixture.options);
  await adapter.newSession();
  fixture.run.mockRejectedValue(new Error("no server running"));
  const ends = vi.spyOn(paneProcess, "processEnds").mockResolvedValue(true);
  await expect(adapter.terminate()).resolves.toBeUndefined();
  ends.mockResolvedValue(false);
  await expect(adapter.terminate()).rejects.toThrow("no server running");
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

it("keeps the next request when history is compacted between turns", async () => {
  const fixture = fakePane();
  const adapter = new AgyTmuxAdapter(fixture.options);
  await adapter.newSession();
  await adapter.submit({ correlationId: "first", text: "original input" });
  await fixture.write("answer");
  fixture.screen(frame("? for shortcuts"));
  await adapter.reconcile();
  expect(await adapter.reconcile()).toMatchObject([
    { kind: "output" },
    { kind: "turn-completed" },
  ]);

  const oldPath = transcriptPath();
  const compacted = (await readFile(oldPath, "utf8")).replace(
    "original input",
    "summary",
  );
  await writeFile(oldPath, compacted);
  fixture.currentProcess
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(false);
  const nextConversation = "4938aefc-42a6-4342-879e-88daff4c2421";
  fixture.useConversation(nextConversation);
  await expect(
    adapter.submit({ correlationId: "second", text: "next request" }),
  ).resolves.toEqual({ turnId: "second" });
  expect(adapter.snapshot().conversation).toBe(nextConversation);
  expect(fixture.key).toHaveBeenCalledTimes(2);
  expect(await readFile(oldPath, "utf8")).toBe(compacted);
});

it("waits out an unstable snapshot before pasting the next request", async () => {
  const fixture = fakePane();
  const adapter = new AgyTmuxAdapter(fixture.options);
  await adapter.newSession();
  await adapter.submit({ correlationId: "first", text: "first request" });
  await fixture.write("answer");
  fixture.screen(frame("? for shortcuts"));
  await adapter.reconcile();
  await adapter.reconcile();

  // Keep the pre-paste snapshot, then append the next input to the same log.
  const path = transcriptPath();
  const prior = await readFile(path, "utf8");
  const read = vi.spyOn(history, "transcript").mockResolvedValueOnce(undefined);
  fixture.key.mockImplementationOnce(async () => {
    const envelope = fixture.saved()?.envelope;
    if (!envelope) throw new Error("Expected saved input");
    await writeFile(
      path,
      prior +
        JSON.stringify({
          step_index: 2,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          status: "DONE",
          content: `<USER_REQUEST>\n${envelope}\n</USER_REQUEST>`,
        }) +
        "\n",
    );
  });
  await expect(
    adapter.submit({ correlationId: "second", text: "next request" }),
  ).resolves.toEqual({ turnId: "second" });
  expect(read).toHaveBeenCalledTimes(3);
  expect(adapter.snapshot().conversation).toBe(conversation);
  expect(fixture.start).toHaveBeenCalledTimes(1);
  expect(fixture.key).toHaveBeenCalledTimes(2);
});

it("does not paste a queued request when the adapter closes during a snapshot read", async () => {
  const fixture = fakePane();
  const adapter = new AgyTmuxAdapter(fixture.options);
  await adapter.newSession();
  await adapter.submit({ correlationId: "first", text: "first request" });
  await fixture.write("answer");
  fixture.screen(frame("? for shortcuts"));
  await adapter.reconcile();
  await adapter.reconcile();
  const read = history.transcript;
  vi.spyOn(history, "transcript").mockImplementationOnce(async (...args) => {
    await adapter.close();
    return read(...args);
  });
  await expect(
    adapter.submit({ correlationId: "closed", text: "not sent" }),
  ).rejects.toThrow("adapter closed");
  expect(fixture.saved()?.correlationId).toBe("first");
  expect(fixture.paste).toHaveBeenCalledTimes(1);
  expect(fixture.key).toHaveBeenCalledTimes(1);
  expect(adapter.snapshot().draft).toBeUndefined();
});
