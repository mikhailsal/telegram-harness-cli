import { expect, it } from "vitest";
import { AnswerNotSentError } from "../../../src/adapters/contract.ts";
import { Approvals } from "../../../src/adapters/codex-protocol/approvals.ts";

const request = {
  id: 1,
  kind: "approval" as const,
  params: {},
  detail: "ls",
  turnId: "turn",
};
const allow = {
  requestId: "1",
  decision: { kind: "approval" as const, approved: true },
};

it("sends an answer again only when it never left", async () => {
  // protects=a failed send can be repeated, and an answer that may have arrived cannot; fails_when=both failures look the same to the core; no_claim=what Codex does with a second answer
  const sent: unknown[] = [];
  let connected = false;
  const approvals = new Approvals((message) => {
    if (!connected) throw new Error("Protocol disconnected");
    sent.push(message);
  });
  approvals.add(request);
  await expect(approvals.answer(allow)).rejects.toBeInstanceOf(
    AnswerNotSentError,
  );
  connected = true;
  const answered = approvals.answer(allow);
  approvals.disconnected();
  await expect(answered).rejects.toThrow("before approval acknowledgement");
  await expect(answered).rejects.not.toBeInstanceOf(AnswerNotSentError);
  approvals.add(request);
  await expect(approvals.answer(allow)).rejects.toThrow("not pending");
  await expect(approvals.answer(allow)).rejects.not.toBeInstanceOf(
    AnswerNotSentError,
  );
  expect(sent).toEqual([{ id: 1, result: { decision: "accept" } }]);
});
