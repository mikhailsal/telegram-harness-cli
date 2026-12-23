import { expect, it } from "vitest";
import { codexFailure } from "../../src/adapters/codex-failure.ts";
import { historyEvents } from "../../src/adapters/codex-protocol/events.ts";
import { turnSchema } from "../../src/adapters/codex-protocol/schema.ts";

const completed = (status: string, error: unknown) =>
  historyEvents(
    "s",
    turnSchema.parse({ id: "t", status, items: [], error }),
  ).at(-1);

it("keeps the exact error of a failed protocol turn", () => {
  expect(
    completed("failed", {
      message: "Selected model is at capacity. Please try a different model.",
      codexErrorInfo: "serverOverloaded",
      additionalDetails: null,
    }),
  ).toEqual({
    kind: "turn-completed",
    sessionId: "s",
    turnId: "t",
    cursor: "t/complete",
    outcome: "failed",
    failure: "Selected model is at capacity. Please try a different model.",
  });
});
it("reports a failure without a readable error and ignores errors of other turns", () => {
  for (const error of [undefined, null, "text", { message: 1 }])
    expect(completed("failed", error)).not.toHaveProperty("failure");
  expect(completed("failed", "text")).toMatchObject({ outcome: "failed" });
  expect(completed("interrupted", { message: "x" })).not.toHaveProperty(
    "failure",
  );
});
it("adds details that the message lacks", () => {
  expect(
    codexFailure({ message: "Stream lost", additionalDetails: "HTTP 503" }),
  ).toEqual({ failure: "Stream lost\nHTTP 503" });
  expect(
    codexFailure({ message: "Lost: HTTP 503", additional_details: "HTTP 503" }),
  ).toEqual({ failure: "Lost: HTTP 503" });
});
it("shortens a very long error", () => {
  const { failure } = codexFailure({ message: "x".repeat(5000) });
  expect(failure).toBe(`${"x".repeat(2000)}…`);
});
