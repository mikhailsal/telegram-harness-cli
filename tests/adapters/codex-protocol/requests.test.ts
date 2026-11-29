import { expect, it } from "vitest";
import {
  requestFields,
  requestResult,
} from "../../../src/adapters/codex-protocol/requests.js";

it("reads the card text and the questions of a Codex request", () => {
  // protects=the card shows the command, then the reason, then the item id; fails_when=the order changes or a malformed request shows garbage; no_claim=none beyond protects
  expect(requestFields({ command: "ls", reason: "why" }, false)).toEqual({
    approvalDetail: "ls",
  });
  expect(requestFields({ reason: "why", itemId: "i" }, false)).toEqual({
    approvalDetail: "why",
  });
  expect(requestFields({ itemId: "i" }, false)).toEqual({
    approvalDetail: "i",
  });
  expect(requestFields({ command: 1 }, false)).toEqual({});
  // protects=a question without isSecret counts as not secret, and a malformed question request carries no questions; fails_when=a malformed request reaches the chat; no_claim=none beyond protects
  expect(
    requestFields({ questions: [{ id: "q", question: "Why?" }] }, true),
  ).toEqual({ questions: [{ id: "q", question: "Why?", isSecret: false }] });
  expect(requestFields({ questions: [] }, true)).toEqual({});
  // protects=a malformed request that asks for a secret still counts as secret, as it did before the typed fields; fails_when=a malformed sibling hides the secret and the turn is not refused; no_claim=the refusal itself (tests of the secret path in core)
  const secret = { id: "a", question: "Password?", isSecret: true };
  for (const questions of [
    [secret],
    [secret, { id: "", question: "x" }],
    [{ isSecret: true }],
  ])
    expect(requestFields({ questions }, true)).toEqual({
      questions: [{ id: "", question: "", isSecret: true }],
    });
  expect(
    requestFields({ questions: [{ id: "", isSecret: false }] }, true),
  ).toEqual({});
  // protects=a huge malformed request neither throws out of the message handler nor hides a secret; fails_when=validation runs before the secret check or its RangeError escapes; no_claim=the size where zod overflows (100000 options did on Node 24)
  const options = Array.from({ length: 100000 }, () => ({ label: 1 }));
  expect(requestFields({ questions: [{ ...secret, options }] }, true)).toEqual({
    questions: [{ id: "", question: "", isSecret: true }],
  });
  expect(
    requestFields({ questions: [{ id: "b", question: "?", options }] }, true),
  ).toEqual({});
});

it("answers Codex with accept, decline or the collected answers", () => {
  // protects=the bridge's typed decision becomes the exact Codex result; fails_when=an approval is sent as answers or the reverse; no_claim=none beyond protects
  expect(requestResult(false, { kind: "approval", approved: true })).toEqual({
    decision: "accept",
  });
  expect(requestResult(false, { kind: "approval", approved: false })).toEqual({
    decision: "decline",
  });
  const answers = { q: { answers: ["yes"] } };
  expect(requestResult(true, { kind: "answers", answers })).toEqual({
    answers,
  });
  expect(() =>
    requestResult(true, { kind: "approval", approved: true }),
  ).toThrow(/needs answers/);
  expect(() => requestResult(false, { kind: "answers", answers })).toThrow(
    /needs a decision/,
  );
});
