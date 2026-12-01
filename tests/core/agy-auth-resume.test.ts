import { expect, it } from "vitest";
import { startBridge } from "../../src/core/runtime.js";
import { untilAbort } from "../../src/core/runtime-util.js";
import {
  channel,
  config,
  directory,
  event,
  FakeAdapter,
  FakeChannel,
  inspect,
  waitFor,
} from "./runtime-fixture.js";

class StopChannel extends FakeChannel {
  private readonly stopQueued = Promise.withResolvers<boolean>();

  override async poll(
    offset: number,
    signal?: AbortSignal,
  ): ReturnType<FakeChannel["poll"]> {
    if (offset === event.updateId + 1 && signal)
      await untilAbort(this.stopQueued.promise, signal);
    return super.poll(offset, signal);
  }

  sendStop(): void {
    this.updates.push({
      ...event,
      kind: "command",
      command: "stop",
      arguments: "",
      updateId: event.updateId + 1,
      messageId: event.messageId + 1,
    });
    this.stopQueued.resolve(true);
  }
}

class DelayedAuthFailure extends FakeAdapter {
  private first: string | undefined;

  override submit({
    correlationId,
  }: {
    correlationId: string;
  }): Promise<{ turnId: string }> {
    this.submitted++;
    if (this.first) return Promise.reject(new Error("ACP is unavailable"));
    this.first = correlationId;
    return Promise.resolve({ turnId: "turn-before-auth" });
  }

  expire(untouched = false): void {
    if (!this.first) throw new Error("Expected an active turn");
    this.events.push({
      kind: "submit-auth-required",
      sessionId: "thread",
      cursor: "auth-hold",
      errorCode: "authenticationRequired",
      ...(untouched ? { correlationId: this.first } : {}),
    });
    if (!untouched)
      this.events.push({
        kind: "turn-completed",
        sessionId: "thread",
        cursor: "auth-failed",
        correlationId: this.first,
        outcome: "failed",
      });
    this.events.push({
      kind: "error",
      sessionId: "thread",
      cursor: "auth-disconnect",
      errorCode: "authenticationRequired",
    });
    this.wake?.();
  }
}

function startAuthRun(fake: FakeChannel, signedOut: DelayedAuthFailure) {
  const signedIn = Object.assign(new FakeAdapter(), {
    pendingState: (): Promise<"none"> => Promise.resolve("none"),
  });
  const controller = new AbortController();
  let canConnect = false;
  let opened = false;
  const running = startBridge(
    directory,
    { ...config(), harness: "agy" },
    {
      channel: channel(fake),
      adapterFactory: () => {
        if (canConnect) return Promise.resolve(signedIn);
        if (opened) return Promise.reject(new Error("Authentication required"));
        opened = true;
        return Promise.resolve(signedOut);
      },
      signal: controller.signal,
      tickIntervalMs: 20,
    },
  );
  return {
    signedIn,
    signIn: () => {
      canConnect = true;
    },
    async close() {
      controller.abort();
      await running;
    },
  };
}

it("preserves the next queued prompt when auth expires during an active prompt", async () => {
  const fake = new FakeChannel();
  fake.updates = [
    event,
    { ...event, updateId: event.updateId + 1, messageId: 21 },
  ];
  const signedOut = new DelayedAuthFailure();
  const run = startAuthRun(fake, signedOut);
  try {
    await waitFor(
      () =>
        signedOut.submitted === 1 &&
        inspect((store) => store.listTurns(["queued"]).length) === 1,
    );
    signedOut.expire();
    await waitFor(() =>
      fake.notices.some((notice) => notice.includes("agy acp --login")),
    );
    expect(signedOut.submitted).toBe(1);
    expect(inspect((store) => store.listTurns(["queued"]))).toHaveLength(1);
    run.signIn();
    await waitFor(() => fake.deliveries.includes("visible answer"));
    expect(run.signedIn.submitted).toBe(1);
    expect(inspect((store) => store.getInbox(event.updateId + 1)?.status)).toBe(
      "consumed",
    );
  } finally {
    await run.close();
  }
});

it("keeps a stopped turn cancelled when its prompt is rejected before authentication", async () => {
  const fake = new StopChannel();
  fake.updates = [event];
  const signedOut = new DelayedAuthFailure();
  const run = startAuthRun(fake, signedOut);
  try {
    await waitFor(
      () => inspect((store) => store.listTurns(["active"]).length) === 1,
    );
    fake.sendStop();
    await waitFor(
      () =>
        inspect((store) =>
          store
            .listTurns(["active"])
            .some((turn) => store.getCursor(`user-stop/${turn.id}`) === "1"),
        ) === true,
    );
    signedOut.expire(true);
    await waitFor(() =>
      fake.notices.some((notice) => notice.includes("agy acp --login")),
    );
    expect(inspect((store) => store.listTurns(["queued"]))).toHaveLength(0);
    expect(inspect((store) => store.listTurns(["cancelled"]))).toHaveLength(1);
    run.signIn();
    await waitFor(() => run.signedIn.reconciled === 1);
    expect(run.signedIn.submitted).toBe(0);
    expect(inspect((store) => store.getInbox(event.updateId)?.status)).toBe(
      "consumed",
    );
  } finally {
    await run.close();
  }
});
