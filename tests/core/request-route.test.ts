import { expect, it, vi } from "vitest";
import { message, setup } from "./continuation-fixture.js";

it.each([
  ["nobody has written to the bot", "", undefined],
  ["the last user was removed from the allowlist", "2", undefined],
  ["the turn's user was removed from the allowlist", "1", 2],
])("declines a request of a named turn when %s", async (_case, user, only) => {
  // protects=a request without an allowed chat gets an answer and keeps the connection; fails_when=the engine throws, or the card goes to a removed user; no_claim=what Codex does after the decline
  const { engine, store, context } = setup();
  (context.adapter.capabilities as Set<string>).add("approve");
  const approve = vi.fn().mockResolvedValue(undefined);
  context.adapter.approve = approve;
  try {
    if (only) {
      await engine.accept([message(7, "task")], 8);
      context.config.allowlist = [only];
    } else
      await engine.event({
        kind: "turn-started",
        sessionId: "thread",
        turnId: "turn-1",
        cursor: "turn-1/start",
      });
    store.setCursor("chat-id", user);
    store.setCursor("user-id", user);
    await engine.event({
      kind: "approval-requested",
      sessionId: "thread",
      turnId: "turn-1",
      requestId: "mcp",
      cursor: "approval/mcp",
      approvalDetail: "Allow the tool?",
    });
    expect(store.listRequests(["pending"])).toHaveLength(0);
    expect(approve).toHaveBeenCalledExactlyOnceWith({
      requestId: "mcp",
      decision: { kind: "approval", approved: false },
    });
  } finally {
    await engine.close();
    store.close();
  }
});
