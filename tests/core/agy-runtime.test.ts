import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { HarnessAdapter } from "../../src/adapters/contract.js";
import { AcpRpcError } from "../../src/adapters/agy-acp/transport.js";
import { ConfigurationError } from "../../src/core/config.js";
import { startBridge } from "../../src/core/runtime.js";
import { agyHarness } from "../../src/harnesses/agy.js";
import { openStore } from "../../src/store/index.js";
import {
  at,
  channel,
  config,
  directory,
  event,
  FakeAdapter,
  FakeChannel,
  inspect,
  waitFor,
} from "./runtime-fixture.js";

class AgyAdapter extends FakeAdapter {
  pendingState(): Promise<"none"> {
    return Promise.resolve("none");
  }
}

it("refuses bridge startup when the selected Antigravity safety policy is unavailable", async () => {
  const check = vi
    .spyOn(agyHarness, "preflight")
    .mockRejectedValue(
      new ConfigurationError([
        { path: "sandbox", message: "strict permissions required" },
      ]),
    );
  try {
    const fake = new FakeChannel();
    await expect(
      startBridge(
        directory,
        { ...config(), harness: "agy" },
        { channel: channel(fake) },
      ),
    ).rejects.toThrow("strict permissions required");
    expect(check).toHaveBeenCalledOnce();
    expect(fake.calls).toHaveLength(0);
  } finally {
    check.mockRestore();
  }
});

function seedRestart(): void {
  const store = openStore(join(directory, ".thc", "store.db"));
  try {
    store.putEntity({ id: "e", directory, botId: "123456", createdAt: at });
    store.setCursor("entity-id", "e");
    store.setCursor("chat-id", event.chatId);
    store.activateSession(
      {
        id: "saved",
        entityId: "e",
        harness: "agy-acp",
        externalId: "thread",
        startedAt: at,
        endedAt: null,
      },
      '{"kind":"acp","sessionId":"thread"}',
    );
    store.createTurn({
      id: "running",
      entityId: "e",
      source: "telegram",
      createdAt: at,
    });
    store.transitionTurn("running", "queued", "active", {
      sessionId: "saved",
      externalTurnId: "lost-turn",
    });
    store.recordInbox({
      updateId: event.updateId,
      entityId: "e",
      chatId: event.chatId,
      userId: event.userId,
      receivedAt: at,
      payload: JSON.stringify(event),
    });
    store.queueInbox(
      { id: "queued", entityId: "e", source: "telegram", createdAt: at },
      [event.updateId],
    );
  } finally {
    store.close();
  }
}

it("resumes the ACP session and interrupts old work without resubmitting it", async () => {
  seedRestart();
  const fake = new FakeChannel();
  const adapter = new AgyAdapter();
  const controller = new AbortController();
  const running = startBridge(
    directory,
    { ...config(), harness: "agy" },
    {
      channel: channel(fake),
      adapterFactory: () => Promise.resolve(adapter),
      signal: controller.signal,
      tickIntervalMs: 20,
    },
  );
  try {
    await waitFor(
      () => inspect((store) => store.getTurn("queued")?.status) === "completed",
    );
    expect(adapter.reconciled).toBe(1);
    expect(adapter.sessions).toBe(0);
    expect(adapter.submitted).toBe(1);
    expect(inspect((store) => store.getCursor("active-session"))).toBe("saved");
    expect(inspect((store) => store.getTurn("running")?.status)).toBe(
      "interrupted",
    );
    expect(fake.deliveries).toEqual([
      "⚠️ Task interrupted when the bridge restarted",
      "visible answer",
    ]);
  } finally {
    controller.abort();
    await running;
  }
});

class MissingAgySession extends AgyAdapter {
  override reconcile(): Promise<never[]> {
    return Promise.reject(new AcpRpcError("Session not found: thread", -32002));
  }
}

it("starts a new ACP conversation after Antigravity confirms the saved one is gone", async () => {
  seedRestart();
  const fake = new FakeChannel();
  const missing = new MissingAgySession();
  const replacement = new AgyAdapter();
  const controller = new AbortController();
  const running = startBridge(
    directory,
    { ...config(), harness: "agy" },
    {
      channel: channel(fake),
      adapterFactory: () => Promise.resolve(missing),
      freshAdapterFactory: () => Promise.resolve(replacement),
      signal: controller.signal,
      tickIntervalMs: 20,
    },
  );
  try {
    await waitFor(
      () => inspect((store) => store.getTurn("queued")?.status) === "completed",
    );
    expect(
      inspect((store) => store.getSession("saved")?.endedAt),
    ).not.toBeNull();
    expect(inspect((store) => store.getTurn("running")?.status)).toBe(
      "interrupted",
    );
    expect(replacement.sessions).toBe(1);
    expect(replacement.submitted).toBe(1);
    expect(
      fake.notices.some((notice) =>
        notice.includes("no longer has the saved conversation"),
      ),
    ).toBe(true);
  } finally {
    controller.abort();
    await running;
  }
});

class SignedOutAdapter extends AgyAdapter {
  override submit(input: {
    correlationId: string;
  }): Promise<{ turnId: string }> {
    this.submitted++;
    this.events.push(
      {
        kind: "submit-auth-required",
        sessionId: "thread",
        cursor: "auth-rejection",
        correlationId: input.correlationId,
        errorCode: "authenticationRequired",
      },
      {
        kind: "error",
        sessionId: "thread",
        cursor: "auth-drop",
        errorCode: "authenticationRequired",
      },
    );
    this.wake?.();
    return Promise.resolve({ turnId: "unaccepted" });
  }
}

it("holds definitively unaccepted input until Antigravity signs in", async () => {
  const fake = new FakeChannel();
  fake.updates = [event];
  const signedOut = new SignedOutAdapter();
  const signedIn = new AgyAdapter();
  const controller = new AbortController();
  let login = false;
  let opened = false;
  const running = startBridge(
    directory,
    { ...config(), harness: "agy" },
    {
      channel: channel(fake),
      adapterFactory: () => {
        if (login) return Promise.resolve(signedIn);
        if (opened) return Promise.reject(new Error("Authentication required"));
        opened = true;
        return Promise.resolve(signedOut);
      },
      signal: controller.signal,
      tickIntervalMs: 20,
    },
  );
  try {
    await waitFor(() =>
      fake.notices.some((notice) => notice.includes("agy acp --login")),
    );
    expect(signedOut.submitted).toBe(1);
    expect(inspect((store) => store.getInbox(event.updateId)?.status)).toBe(
      "assigned",
    );
    expect(inspect((store) => store.listTurns(["queued"]))).toHaveLength(1);
    login = true;
    await waitFor(() => fake.deliveries.includes("visible answer"));
    expect(signedIn.submitted).toBe(1);
    expect(inspect((store) => store.getInbox(event.updateId)?.status)).toBe(
      "consumed",
    );
  } finally {
    controller.abort();
    await running;
  }
});

class SteeringAdapter extends AgyAdapter {
  override readonly capabilities: HarnessAdapter["capabilities"] = new Set([
    "submit",
    "observe",
    "steer",
  ]);
  first: string | undefined;
  followup: string | undefined;
  steering = 0;

  override submit(input: {
    correlationId: string;
    text: string;
  }): Promise<{ turnId: string }> {
    if (this.first) return super.submit(input);
    this.submitted++;
    this.first = input.correlationId;
    return Promise.resolve({ turnId: "initial" });
  }

  steer(input: { correlationId: string }): Promise<"pending"> {
    this.steering++;
    this.followup = input.correlationId;
    return Promise.resolve("pending");
  }

  rejectFollowup(correlationId: string): void {
    this.events.push({
      kind: "steer-rejected",
      sessionId: "thread",
      cursor: "steer-reject",
      turnId: "initial",
      correlationId,
    });
    this.wake?.();
  }

  finishFirst(correlationId: string): void {
    this.events.push({
      kind: "turn-completed",
      sessionId: "thread",
      cursor: "first-done",
      turnId: "initial",
      correlationId,
      text: "first answer",
    });
    this.wake?.();
  }
}

it("holds an unconfirmed steer and queues it again after the original turn", async () => {
  const fake = new FakeChannel();
  fake.updates = [
    { ...event },
    { ...event, updateId: event.updateId + 1, messageId: 21 },
  ];
  const adapter = new SteeringAdapter();
  const controller = new AbortController();
  const running = startBridge(
    directory,
    { ...config(), harness: "agy", mode: "steer" },
    {
      channel: channel(fake),
      adapterFactory: () => Promise.resolve(adapter),
      signal: controller.signal,
      tickIntervalMs: 20,
    },
  );
  try {
    await waitFor(() => adapter.steering === 1);
    const first = adapter.first;
    const followup = adapter.followup;
    if (!first || !followup) throw new Error("Expected both queued inputs");
    expect(inspect((store) => store.getTurn(followup)?.status)).toBe(
      "submitting",
    );
    expect(inspect((store) => store.getInbox(event.updateId + 1)?.status)).toBe(
      "assigned",
    );
    adapter.rejectFollowup(followup);
    await waitFor(
      () => inspect((store) => store.getTurn(followup)?.status) === "queued",
    );
    expect(inspect((store) => store.getTurn(first)?.status)).toBe("active");
    expect(adapter.steering).toBe(1);
    adapter.finishFirst(first);
    await waitFor(
      () => inspect((store) => store.getTurn(followup)?.status) === "completed",
    );
    expect(adapter.steering).toBe(1);
    expect(adapter.submitted).toBe(2);
    expect(fake.deliveries).toEqual(["first answer", "visible answer"]);
  } finally {
    controller.abort();
    await running;
  }
});
