import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  InputNotSentError,
  UnsupportedCapabilityError,
} from "../../../src/adapters/contract.js";
import { freehandHarness } from "../../../src/harnesses/freehand.js";
import { processState } from "../../fakes/claudecode.js";
import { answer, setup } from "./fixture.js";

const stopScope = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock(import("../../../src/adapters/claudecode/scope.js"), () => ({
  scopedClaudeCommand: (_: string, command: string, args: string[]) => ({
    command,
    args,
  }),
  confirmClaudeScope: () => Promise.resolve(),
  claudeScopeExited: () => Promise.resolve(true),
  stopClaudeScope: stopScope,
}));

it("sends prompts through stdin and resumes the session Freehand created", async () => {
  const { open, store } = await setup();
  const chat = await open();
  const event = await chat.turn("--first\nprompt", {
    model: "beta",
    effort: "high",
  });
  const first = answer(event);
  expect(first).toMatchObject({
    prompt: "--first\nprompt",
    resumed: false,
    token: null,
    separator: "\u2028",
  });
  expect(first.args).toEqual([
    "-p",
    "-",
    "--json",
    "--model",
    "beta",
    "--effort",
    "high",
  ]);
  expect(event).toMatchObject({
    correlationId: "request---first\nprompt",
    sessionId: freehandHarness.externalId(
      store.getCursor("adapter-descriptor") ?? "",
    ),
  });
  expect(chat.seen).toContainEqual(
    expect.objectContaining({
      progress: { kind: "command", detail: "npm test" },
    }),
  );
  await chat.adapter.close();

  const reopened = await open();
  const second = answer(await reopened.turn("second"));
  expect(second).toMatchObject({ id: first.id, resumed: true });
  expect(second.args).toEqual(["-p", "-", "--json", "--resume", first.id]);
});

it("starts a separate Freehand session after a rotation", async () => {
  const { open, config, directory, store } = await setup();
  const chat = await open();
  const first = answer(await chat.turn("first"));
  await chat.adapter.prepareSessionRotation?.();
  const fresh = await freehandHarness.fresh({ config, directory, store });
  const { id } = await fresh.newSession();
  freehandHarness.persist(fresh, store, id);
  const second = answer(await (await open()).turn("second"));
  expect(second.resumed).toBe(false);
  expect(second.id).not.toBe(first.id);
});

it("interrupts a turn with SIGINT and accepts the next one", async () => {
  const { open, store } = await setup();
  const chat = await open();
  const turnId = await chat.submit("hold");
  const tool = await chat.toolPid();
  expect(await chat.adapter.pendingState?.()).toBe("some");
  await expect(chat.submit("too early")).rejects.toThrow(InputNotSentError);
  await expect(chat.adapter.prepareSessionRotation?.()).rejects.toThrow(
    "not idle",
  );
  await chat.adapter.interrupt("another turn");
  await chat.adapter.interrupt(turnId);
  expect(await chat.completed()).toMatchObject({
    turnId,
    outcome: "interrupted",
  });
  await vi.waitFor(async () => {
    expect([undefined, "Z"]).toContain(await processState(tool));
  });
  expect(store.getCursor("freehand-process")).toBe("");
  expect(await chat.adapter.pendingState?.()).toBe("none");
  expect(answer(await chat.turn("next")).resumed).toBe(true);
});

it("ends a process that ignores SIGINT together with its command", async () => {
  const { open } = await setup();
  const chat = await open();
  const turnId = await chat.submit("stubborn");
  const tool = await chat.toolPid();
  await chat.adapter.interrupt(turnId);
  expect(await chat.completed()).toMatchObject({ outcome: "interrupted" });
  expect([undefined, "Z"]).toContain(await processState(tool));
});

it("stops the running turn when the bridge closes the adapter", async () => {
  const { open, store } = await setup();
  const chat = await open();
  await chat.submit("hold");
  const tool = await chat.toolPid();
  await chat.adapter.close();
  expect([undefined, "Z"]).toContain(await processState(tool));
  expect(store.getCursor("freehand-process")).toBe("");
  await expect(chat.submit("late")).rejects.toThrow(InputNotSentError);
});

it("reports a killed process and resumes the session afterwards", async () => {
  const { open } = await setup();
  const chat = await open();
  expect(await chat.turn("crash")).toMatchObject({
    outcome: "failed",
    errorCode: "processFailed",
    diagnostics: { stage: "stream", signal: "SIGKILL" },
  });
  expect(answer(await chat.turn("next")).resumed).toBe(true);
});

it("ends the worker of a crashed bridge before it opens the session", async () => {
  const { open } = await setup();
  const crashed = await open();
  await crashed.submit("hold");
  const tool = await crashed.toolPid();
  const chat = await open();
  expect([undefined, "Z"]).toContain(await processState(tool));
  expect(answer(await chat.turn("next")).resumed).toBe(true);
});

it("does not start a turn while an earlier worker may still run", async () => {
  const { open, config, directory, store } = await setup();
  const running = await open();
  await running.submit("hold");
  await running.toolPid();
  const owner = store.getCursor("freehand-process") ?? "";
  const other = await freehandHarness.fresh({ config, directory, store });
  const events = other.observe()[Symbol.asyncIterator]();
  await other.submit({ correlationId: "other", text: "other" });
  expect((await events.next()).value).toMatchObject({
    outcome: "failed",
    errorCode: "processCleanupFailed",
    diagnostics: { stage: "cleanup" },
  });
  expect(store.getCursor("freehand-process")).toBe(owner);
  await other.close();
});

it.each([
  ["busy", { errorCode: "sessionBusy" }],
  ["missing", { errorCode: "sessionNotFound" }],
  ["auth", { errorCode: "authenticationRequired" }],
  ["refused-session_busy", { errorCode: "sessionBusy" }],
  ["refused-session_not_found", { errorCode: "sessionNotFound" }],
  ["refused-session_not_unique", { errorCode: "sessionNotFound" }],
  ["refused-credentials", { errorCode: "authenticationRequired" }],
  [
    "refused-empty_task",
    { errorCode: "other", failure: "why: refused-empty_task" },
  ],
  ["new-schema", { errorCode: "versionMismatch" }],
  ["no-session", { errorCode: "versionMismatch" }],
  ["limit", { errorCode: "other", failure: "The usage limit resets at 18:00" }],
  [
    "traceback",
    { errorCode: "processFailed", failure: "ValueError: broken settings" },
  ],
])("explains a failed turn: %s", async (prompt, expected) => {
  const { open } = await setup();
  const chat = await open();
  const event = await chat.turn(prompt);
  expect(event).toMatchObject({ outcome: "failed", ...expected });
  expect(event.failure).toBe(
    "failure" in expected ? expected.failure : undefined,
  );
  expect(JSON.stringify(event)).not.toContain("private account detail");
});

it("reports an executable that cannot start", async () => {
  const { config, directory, store } = await setup();
  const adapter = await freehandHarness.open({
    config: { ...config, freehand: { executable: "/nonexistent/freehand" } },
    directory,
    store,
  });
  const events = adapter.observe()[Symbol.asyncIterator]();
  await adapter.submit({ correlationId: "first", text: "first" });
  expect((await events.next()).value).toMatchObject({
    outcome: "failed",
    errorCode: "processFailed",
    diagnostics: { stage: "launch", errno: "ENOENT" },
  });
  await adapter.close();
});

it("rejects what Freehand cannot do", async () => {
  const { open } = await setup();
  const { adapter } = await open();
  await expect(adapter.attach()).rejects.toThrow(UnsupportedCapabilityError);
  await expect(
    adapter.approve({
      requestId: "request",
      decision: { kind: "approval", approved: true },
    }),
  ).rejects.toThrow(UnsupportedCapabilityError);
  expect(await adapter.reconcile("")).toEqual([]);
});

it("does not start Freehand when the stop comes first", async () => {
  const { open, store } = await setup();
  const chat = await open();
  await chat.adapter.interrupt(await chat.submit("hold"));
  expect(await chat.completed()).toMatchObject({ outcome: "interrupted" });
  expect(store.getCursor("freehand-process") ?? "").toBe("");
  expect(answer(await chat.turn("next")).resumed).toBe(false);
});

it("ends commands that a stopped Freehand left behind", async () => {
  const { open } = await setup();
  const chat = await open();
  const turnId = await chat.submit("leaky");
  const tool = await chat.toolPid();
  await chat.adapter.interrupt(turnId);
  expect(await chat.completed()).toMatchObject({ outcome: "interrupted" });
  expect([undefined, "Z"]).toContain(await processState(tool));
});

it.each([
  ["leave-interrupted", "interrupted"],
  ["leave-error", "failed"],
  ["leave-crash", "failed"],
])("ends commands that a task left behind: %s", async (task, outcome) => {
  const { open } = await setup();
  const chat = await open();
  await chat.submit(task);
  const tool = await chat.toolPid();
  expect(await chat.completed()).toMatchObject({ outcome });
  expect([undefined, "Z"]).toContain(await processState(tool));
});

it("remembers the worker when a stop cannot be verified", async () => {
  const { open, store } = await setup();
  const chat = await open();
  const turnId = await chat.submit("hold");
  await chat.toolPid();
  stopScope.mockRejectedValueOnce(new Error("systemd is unavailable"));
  await chat.adapter.interrupt(turnId);
  expect(await chat.completed()).toMatchObject({
    outcome: "failed",
    errorCode: "processCleanupFailed",
  });
  expect(store.getCursor("freehand-process")).not.toBe("");
});

it("keeps a server that a finished task started", async () => {
  const { open } = await setup();
  const chat = await open();
  const { server } = answer(await chat.turn("server"));
  try {
    expect([undefined, "Z"]).not.toContain(await processState(server));
    expect(answer(await chat.turn("next")).resumed).toBe(true);
  } finally {
    process.kill(server, "SIGKILL");
  }
});

it("ends the run when the session cannot be saved", async () => {
  const { open, store } = await setup();
  const chat = await open();
  const save = store.setCursor.bind(store);
  const failing = vi.spyOn(store, "setCursor");
  failing.mockImplementation((name, value) => {
    if (name === "freehand-session") throw new Error("disk full");
    save(name, value);
  });
  expect(await chat.turn("hold")).toMatchObject({
    outcome: "failed",
    errorCode: "processFailed",
  });
  failing.mockRestore();
  expect(answer(await chat.turn("next")).resumed).toBe(false);
});

it("saves an absolute session path for a relative FREEHAND_HOME", async () => {
  const { open, home, store } = await setup();
  vi.stubEnv("FREEHAND_HOME", "../home");
  const chat = await open();
  const { id } = answer(await chat.turn("next"));
  const saved = store.getCursor("freehand-session") ?? "";
  const path = join(home, "sessions", id);
  expect(JSON.parse(saved)).toMatchObject({ path });
});
