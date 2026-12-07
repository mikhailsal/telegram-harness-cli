import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as claudeProcess from "../../../src/adapters/claudecode/process.js";
import { startBridge } from "../../../src/core/runtime.js";
import { fakeClaudeExecutable } from "../../fakes/claudecode.js";
import {
  channel,
  config,
  directory,
  event as fixtureEvent,
  FakeChannel,
  inspect,
  waitFor,
} from "../../core/runtime-fixture.js";

if (fixtureEvent.kind !== "message") throw new Error("Missing fixture message");
const event = fixtureEvent;
const executableDirectories: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    executableDirectories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

class ClaudeTestChannel extends FakeChannel {
  override poll(offset: number, signal?: AbortSignal) {
    const tick = AbortSignal.timeout(50);
    return super.poll(offset, signal ? AbortSignal.any([signal, tick]) : tick);
  }
}

async function launch(
  fake: FakeChannel,
  sandbox: ReturnType<typeof config>["sandbox"] = "read-only",
) {
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(directory, "claude-config"));
  const fixture = await mkdtemp(join(tmpdir(), "thc-claude-executable-"));
  executableDirectories.push(fixture);
  const executable = join(fixture, "fake-claude");
  await writeFile(executable, fakeClaudeExecutable, { mode: 0o700 });
  const controller = new AbortController();
  const running = startBridge(
    directory,
    {
      ...config(),
      sandbox,
      harness: "claudecode",
      claudecode: { executable },
    },
    {
      channel: channel(fake),
      signal: controller.signal,
      tickIntervalMs: 20,
    },
  );
  return async () => {
    controller.abort();
    await running;
  };
}

it("delivers Claude errors and resumes the same session with the next queued Telegram turn", async () => {
  const fake = new ClaudeTestChannel();
  fake.updates = [{ ...event, text: "auth" }];
  const stop = await launch(fake);
  try {
    await waitFor(() =>
      fake.deliveries.some((text) => text.includes("claude auth login")),
    );
    expect(fake.deliveries).toContainEqual(
      expect.stringContaining("subscription"),
    );
    expect(
      inspect((store) => store.getCursor("first-delivery-at")),
    ).toBeUndefined();
    const conversationId = inspect((store) =>
      store.getCursor("active-session"),
    );
    expect(conversationId).toBeTruthy();
    const failedOwner = inspect((store) =>
      store.getCursor("claudecode-process"),
    );
    expect(failedOwner).toBeTruthy();
    fake.updates = [
      {
        ...event,
        updateId: event.updateId + 1,
        messageId: event.messageId + 1,
        text: "follow-up",
      },
    ];
    await waitFor(() =>
      Boolean(inspect((store) => store.getCursor("first-delivery-at"))),
    );
    expect(inspect((store) => store.getCursor("active-session"))).toBe(
      conversationId,
    );
    expect(inspect((store) => store.getCursor("claudecode-process"))).not.toBe(
      failedOwner,
    );
    expect(fake.deliveries).toHaveLength(2);
    expect(fake.deliveries[1]).toContain('"resume":true');
  } finally {
    await stop();
  }
  expect(await readFile(join(directory, ".thc", "bridge.log"), "utf8")).toMatch(
    /"code":"authenticationRequired".*"startupReason":"org_signin_ended"/u,
  );
});

it("delivers one cleanup notice when a Telegram stop cannot verify worker exit", async () => {
  const fake = new ClaudeTestChannel();
  const cleanup = vi
    .spyOn(claudeProcess, "stopClaudeWorker")
    .mockImplementationOnce((owner) =>
      Promise.reject(
        new claudeProcess.ClaudeProcessCleanupError(owner.pid, {
          cause: new Error("private cleanup fixture text"),
        }),
      ),
    );
  fake.updates = [{ ...event, text: "unresponsive-interrupt" }];
  const stop = await launch(fake);
  try {
    await waitFor(() =>
      Boolean(inspect((store) => store.getCursor("claudecode-started"))),
    );
    fake.updates = [
      {
        ...event,
        kind: "command",
        command: "stop",
        arguments: "",
        updateId: event.updateId + 1,
        messageId: event.messageId + 1,
      },
    ];
    await waitFor(() => fake.deliveries.length > 0);
    expect(inspect((store) => store.listTurns(["cancelled"]))).toHaveLength(1);
    expect(inspect((store) => store.listTurns(["failed"]))).toHaveLength(0);
    expect(fake.deliveries).toEqual([
      expect.stringContaining(
        "could not verify that the previous Claude Code worker stopped",
      ),
    ]);
  } finally {
    cleanup.mockRestore();
    await stop();
  }
  const log = await readFile(join(directory, ".thc", "bridge.log"), "utf8");
  expect(log).toMatch(
    /"code":"processCleanupFailed","stage":"cleanup".*"timeoutMs":2000,"precedingStage":"interrupt".*"event":"claudecode.turn-failed"/u,
  );
  expect(log).not.toContain("private cleanup fixture text");
});

it("explains an incompatible Claude version in Telegram", async () => {
  vi.stubEnv("THC_TEST_CLAUDE_WORKER_VERSION", "2.1.338");
  const fake = new ClaudeTestChannel();
  fake.updates = [{ ...event, text: "hello" }];
  const stop = await launch(fake);
  try {
    await waitFor(() => fake.deliveries.length > 0);
    expect(fake.deliveries[0]).toContain(
      "requires a different Claude Code version",
    );
    expect(fake.deliveries[0]).toContain("thc doctor");
    expect(
      inspect((store) => store.getCursor("claudecode-started")),
    ).toBeUndefined();
  } finally {
    await stop();
  }
  expect(await readFile(join(directory, ".thc", "bridge.log"), "utf8")).toMatch(
    /"code":"versionMismatch","stage":"initialize".*"event":"claudecode.turn-failed"/u,
  );
});

it("routes a Claude question through the existing Telegram buttons", async () => {
  const acknowledge = vi.fn(() => Promise.resolve());
  const fake = Object.assign(new ClaudeTestChannel(), {
    answerCallback: acknowledge,
  });
  fake.updates = [{ ...event, text: "question" }];
  const stop = await launch(fake, "workspace-write");
  try {
    await waitFor(() => fake.notices.includes("What should Claude do?"));
    const request = inspect((store) => store.listRequests(["pending"])[0]);
    if (request?.kind !== "question")
      throw new Error("Missing pending Claude question");
    fake.updates = [
      {
        ...event,
        kind: "decision",
        updateId: event.updateId + 1,
        messageId: 71,
        callbackId: "build-button",
        data: `p:${request.id}:q0-0`,
      },
    ];
    await waitFor(() =>
      fake.deliveries.some((text) =>
        text.includes('"What should Claude do?":"Build"'),
      ),
    );
    expect(acknowledge).toHaveBeenCalledWith("build-button");
    expect(inspect((store) => store.getRequest(request.id)?.status)).toBe(
      "answered",
    );
  } finally {
    await stop();
  }
});

it("rotates an idle Claude worker and gives the next Telegram turn a new session", async () => {
  const fake = new ClaudeTestChannel();
  fake.updates = [{ ...event, text: "before new" }];
  const stop = await launch(fake);
  try {
    await waitFor(() => fake.deliveries.length === 1);
    const previous = inspect((store) => store.getCursor("active-session"));
    const rotationUpdateId = event.updateId + 1;
    fake.updates = [
      {
        ...event,
        kind: "command",
        command: "new",
        arguments: "",
        messageId: event.messageId + 1,
        updateId: rotationUpdateId,
      },
      {
        ...event,
        text: "after new",
        messageId: event.messageId + 2,
        updateId: event.updateId + 2,
      },
    ];
    await waitFor(() =>
      Boolean(
        inspect((store) =>
          store.getCursor(`new-completed/${String(rotationUpdateId)}`),
        ),
      ),
    );
    await waitFor(() =>
      fake.deliveries.some(
        (text) => text.includes('"resume":false') && text.includes("after new"),
      ),
    );
    expect(inspect((store) => store.getCursor("active-session"))).not.toBe(
      previous,
    );
  } finally {
    await stop();
  }
});

it("keeps Claude in queue mode and explains unsupported model controls", async () => {
  const fake = new ClaudeTestChannel();
  fake.updates = [
    { ...event, kind: "command", command: "mode", arguments: "steer" },
    {
      ...event,
      kind: "command",
      command: "model",
      arguments: "",
      updateId: event.updateId + 1,
      messageId: event.messageId + 1,
    },
  ];
  const stop = await launch(fake);
  try {
    await waitFor(() =>
      fake.notices.includes(
        "This command is unavailable for Claude Code. See /help.",
      ),
    );
    expect(fake.notices).toContain(
      "Claude Code uses the queue for follow-ups.",
    );
    expect(
      inspect((store) => store.getCursor("followup-mode")),
    ).toBeUndefined();
  } finally {
    await stop();
  }
});

it("tells the Telegram user to start a new conversation when the saved transcript is missing", async () => {
  const fake = new ClaudeTestChannel();
  fake.updates = [{ ...event, text: "save this session" }];
  const stopFirst = await launch(fake);
  try {
    await waitFor(() => fake.deliveries.length === 1);
  } finally {
    await stopFirst();
  }
  await rename(
    join(directory, "claude-config"),
    join(directory, "saved-config"),
  );
  fake.updates = [
    {
      ...event,
      updateId: event.updateId + 1,
      messageId: event.messageId + 1,
      text: "resume",
    },
  ];
  const stopNext = await launch(fake);
  try {
    await waitFor(() =>
      fake.deliveries.some((text) =>
        text.includes("could not find the saved conversation"),
      ),
    );
    expect(fake.deliveries[1]).toContain("/new");
  } finally {
    await stopNext();
  }
});
