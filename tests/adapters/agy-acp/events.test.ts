import { expect, it } from "vitest";
import { acpOutcome, acpUpdate } from "../../../src/adapters/agy-acp/events.ts";

it("only maps updates from the active session and only accepts text chunks", () => {
  const update = {
    sessionId: "active",
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "image", data: "ignored" },
    },
  };
  expect(acpUpdate(update, "other")).toBeUndefined();
  expect(acpUpdate(update, "active")).toBeUndefined();
});

it("maps progress and config updates without deriving output", () => {
  const update = (fields: Record<string, unknown>) =>
    acpUpdate({ sessionId: "active", update: fields }, "active");
  expect(update({ sessionUpdate: "plan" })).toEqual({
    kind: "progress",
    progress: { kind: "thinking" },
  });
  expect(update({ sessionUpdate: "tool_call", kind: "read" })).toEqual({
    kind: "progress",
    progress: { kind: "read" },
  });
  expect(
    update({ sessionUpdate: "config_option_update", configOptions: [] }),
  ).toEqual({ kind: "settings", options: [] });
});

it("treats unknown stop reasons and malformed results as failed turns", () => {
  expect(acpOutcome({ stopReason: "refusal" })).toBe("failed");
  expect(acpOutcome(null)).toBe("failed");
});
