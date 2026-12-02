import assert from "node:assert/strict";
import { expect, it, vi } from "vitest";
import type { ApprovalAnswer } from "../../../src/adapters/contract.ts";
import { AcpPendingRequests } from "../../../src/adapters/agy-acp/pending.ts";
import {
  cancelledRequestResult,
  parseAcpRequest,
  requestResult,
} from "../../../src/adapters/agy-acp/requests.ts";

const permission = {
  sessionId: "s",
  toolCall: {
    name: "write_file",
    kind: "edit",
    title: "File x",
    locations: [{ path: "/work/x" }],
  },
  options: [
    { optionId: "allow", kind: "allow_once" },
    { optionId: "deny", kind: "reject_once" },
  ],
};

it("maps permission requests and only permits one-shot options", () => {
  const request = parseAcpRequest("session/request_permission", permission);
  expect(request).toMatchObject({
    kind: "approval",
    approvalDetail: "File x\n/work/x",
  });
  assert.ok(request);
  expect(requestResult(request, { kind: "approval", approved: false })).toEqual(
    {
      outcome: { outcome: "selected", optionId: "deny" },
    },
  );
  expect(
    parseAcpRequest("session/request_permission", {
      ...permission,
      options: [{ optionId: "all", kind: "allow_always" }],
    }),
  ).toBeUndefined();
});

it("shows the recorded shell command and exposes its sandbox flag for policy", () => {
  const request = parseAcpRequest("session/request_permission", {
    ...permission,
    toolCall: {
      name: "run_command",
      kind: "execute",
      title: "Run terminal command",
      rawInput: { CommandLine: "printf test", BypassSandbox: true },
    },
  });
  expect(request).toMatchObject({
    kind: "approval",
    approvalDetail: "printf test",
    tool: { rawInput: { BypassSandbox: true } },
  });
});

it.each(["read", "delete", "move", "search", "think", "fetch", "switch_mode"])(
  "recognizes permission requests of kind %s without a programmatic name",
  (kind) => {
    expect(
      parseAcpRequest("session/request_permission", {
        ...permission,
        toolCall: { kind, title: "Review this action", locations: null },
      }),
    ).toMatchObject({
      kind: "approval",
      tool: { kind, locations: [] },
      approvalDetail: "Review this action",
    });
  },
);

it("refuses a queued approval when another turn or generation now owns the session", async () => {
  const requests = new AcpPendingRequests();
  const active = { id: "own-turn", generation: 0, cancelling: false };
  const respond = vi.fn(() => Promise.resolve());
  const emit = vi.fn();
  await requests.receive(
    { method: "session/request_permission", params: permission },
    "edit",
    "s",
    active,
    undefined,
    respond,
    vi.fn(() => Promise.resolve()),
    emit,
    () => true,
  );
  const decision = {
    requestId: "own-turn/0/string/edit",
    decision: { kind: "approval" as const, approved: true },
  };
  await expect(
    requests.approve(decision, { ...active, generation: 1 }, respond, emit),
  ).rejects.toThrow("no longer pending");
  await expect(
    requests.approve(decision, { ...active, id: "other-turn" }, respond, emit),
  ).rejects.toThrow("no longer pending");
  expect(respond).not.toHaveBeenCalled();
  await expect(
    requests.approve(decision, active, respond, emit),
  ).resolves.toBeUndefined();
  expect(respond).toHaveBeenCalledOnce();
});

it("maps form questions and strips the recommendation marker", () => {
  const request = parseAcpRequest("elicitation/create", {
    sessionId: "s",
    mode: "form",
    requestedSchema: {
      type: "object",
      properties: {
        q1: {
          type: "string",
          title: "Pick",
          oneOf: [
            { const: "1", title: "(Recommended) Red" },
            { const: "2", title: "Blue" },
          ],
        },
        q1_other: { type: "string", title: "Other" },
      },
    },
  });
  expect(request).toMatchObject({
    kind: "question",
    questions: [{ id: "q1", options: [{ label: "Red" }, { label: "Blue" }] }],
  });
  const answer: ApprovalAnswer = {
    kind: "answers",
    answers: { q1: { answers: ["Red"] } },
  };
  assert.ok(request);
  expect(requestResult(request, answer)).toEqual({
    action: "accept",
    content: { q1: "1" },
  });
  expect(
    requestResult(request, {
      kind: "answers",
      answers: { q1: { answers: ["green"] } },
    }),
  ).toEqual({ action: "accept", content: { q1_other: "green" } });
});

it("rejects secrets, URI locations, and unknown forms", () => {
  expect(
    parseAcpRequest("session/request_permission", {
      ...permission,
      toolCall: {
        ...permission.toolCall,
        locations: [{ path: "https://evil" }],
      },
    }),
  ).toBeUndefined();
  expect(
    parseAcpRequest("elicitation/create", {
      sessionId: "s",
      mode: "url",
      requestedSchema: {},
    }),
  ).toBeUndefined();
  const request = parseAcpRequest("session/request_permission", permission);
  assert.ok(request);
  expect(cancelledRequestResult(request)).toEqual({
    outcome: { outcome: "cancelled" },
  });
});
