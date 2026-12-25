import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ChannelEvent } from "../../../src/channels/index.js";
import { startBridge } from "../../../src/core/runtime.js";
import {
  channel,
  config,
  directory,
  event,
  FakeChannel,
  inspect,
  waitFor,
} from "../../core/runtime-fixture.js";
import { fakeFreehandExecutable } from "../../fakes/freehand.js";

vi.mock(import("../../../src/adapters/claudecode/scope.js"), () => ({
  scopedClaudeCommand: (_: string, command: string, args: string[]) => ({
    command,
    args,
  }),
  confirmClaudeScope: () => Promise.resolve(),
  claudeScopeExited: () => Promise.resolve(true),
  stopClaudeScope: () => Promise.resolve(),
}));
afterEach(() => {
  vi.unstubAllEnvs();
});

if (event.kind !== "message") throw new Error("Missing fixture message");
const message = event;

class Chat extends FakeChannel {
  private sent = 0;
  override poll(offset: number, signal?: AbortSignal) {
    const tick = AbortSignal.timeout(50);
    return super.poll(offset, signal ? AbortSignal.any([signal, tick]) : tick);
  }
  private next() {
    this.sent++;
    const { chatId, userId, sentAt, language } = message;
    return {
      chatId,
      userId,
      sentAt,
      language,
      updateId: message.updateId + this.sent,
      messageId: message.messageId + this.sent,
    };
  }
  say(text: string): void {
    const update: ChannelEvent = { ...message, ...this.next(), text };
    this.updates = [update];
  }
  command(command: string): void {
    this.updates = [
      { ...this.next(), kind: "command", command, arguments: "" },
    ];
  }
  /** Waits until the bridge has sent this text. */
  reads(text: string): Promise<void> {
    return waitFor(() =>
      [...this.deliveries, ...this.notices].some((sent) => sent.includes(text)),
    );
  }
}

async function launch(chat: Chat) {
  const home = join(directory, "freehand-home");
  await mkdir(home);
  vi.stubEnv("FREEHAND_HOME", home);
  const executable = join(directory, "fake-freehand");
  await writeFile(executable, fakeFreehandExecutable);
  await chmod(executable, 0o700);
  const controller = new AbortController();
  const running = startBridge(
    directory,
    {
      ...config(),
      sandbox: "danger-full-access",
      harness: "freehand",
      freehand: { executable },
    },
    { channel: channel(chat), signal: controller.signal, tickIntervalMs: 20 },
  );
  return async () => {
    controller.abort();
    await running;
  };
}

it("answers, compacts, and starts a new conversation from Telegram", async () => {
  const chat = new Chat();
  chat.say("long");
  const stop = await launch(chat);
  try {
    await chat.reads('"resumed":false');
    const first = inspect((store) => store.getCursor("active-session"));
    const mode = join(directory, "freehand-home", "compaction-mode");
    await writeFile(mode, "busy");
    chat.command("compact");
    await chat.reads("running in another Freehand process");
    await writeFile(mode, "ok");
    chat.command("compact");
    await chat.reads("Context compacted");
    chat.command("mode");
    await chat.reads("Freehand uses the queue");
    chat.command("fast");
    await chat.reads("unavailable for Freehand");
    chat.command("status");
    await chat.reads("Harness: Freehand");
    chat.command("new");
    await waitFor(
      () => inspect((store) => store.getCursor("active-session")) !== first,
    );
    chat.command("compact");
    await chat.reads("Nothing to compact yet");
  } finally {
    await stop();
  }
});

it("explains a missing sign-in and a used-up limit in the chat", async () => {
  const chat = new Chat();
  chat.say("auth");
  const stop = await launch(chat);
  try {
    await chat.reads("fake-freehand login");
    chat.say("limit");
    await chat.reads("Freehand error:");
    expect(chat.deliveries.join("\n")).toContain("resets at 18:00");
    chat.say("busy");
    await chat.reads("running in another Freehand process");
    chat.say("missing");
    await chat.reads("could not find the saved conversation");
  } finally {
    await stop();
  }
  expect([...chat.deliveries, ...chat.notices].join("\n")).not.toContain(
    "private account detail",
  );
});
