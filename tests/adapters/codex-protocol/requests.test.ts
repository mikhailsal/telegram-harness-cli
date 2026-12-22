import { expect, it } from "vitest";
import {
  refusal,
  requestFields,
  requestKind,
  requestResult,
} from "../../../src/adapters/codex-protocol/requests.js";

it("reads the card text and the questions of a Codex request", () => {
  // protects=the card shows the command, then the reason, then the item id; fails_when=the order changes or a malformed request shows garbage; no_claim=none beyond protects
  expect(requestFields({ command: "ls", reason: "why" }, "approval")).toEqual({
    approvalDetail: "ls",
  });
  expect(requestFields({ reason: "why", itemId: "i" }, "approval")).toEqual({
    approvalDetail: "why",
  });
  expect(requestFields({ itemId: "i" }, "approval")).toEqual({
    approvalDetail: "i",
  });
  expect(requestFields({ command: 1 }, "approval")).toEqual({});
  // protects=a question without isSecret counts as not secret, and a malformed question request carries no questions; fails_when=a malformed request reaches the chat; no_claim=none beyond protects
  expect(
    requestFields({ questions: [{ id: "q", question: "Why?" }] }, "question"),
  ).toEqual({ questions: [{ id: "q", question: "Why?", isSecret: false }] });
  expect(requestFields({ questions: [] }, "question")).toEqual({});
  // protects=a malformed request that asks for a secret still counts as secret, as it did before the typed fields; fails_when=a malformed sibling hides the secret and the turn is not refused; no_claim=the refusal itself (tests of the secret path in core)
  const secret = { id: "a", question: "Password?", isSecret: true };
  for (const questions of [
    [secret],
    [secret, { id: "", question: "x" }],
    [{ isSecret: true }],
  ])
    expect(requestFields({ questions }, "question")).toEqual({
      questions: [{ id: "", question: "", isSecret: true }],
    });
  expect(
    requestFields({ questions: [{ id: "", isSecret: false }] }, "question"),
  ).toEqual({});
  // protects=a huge malformed request neither throws out of the message handler nor hides a secret; fails_when=validation runs before the secret check or its RangeError escapes; no_claim=the size where zod overflows (100000 options did on Node 24)
  const options = Array.from({ length: 100000 }, () => ({ label: 1 }));
  expect(
    requestFields({ questions: [{ ...secret, options }] }, "question"),
  ).toEqual({
    questions: [{ id: "", question: "", isSecret: true }],
  });
  expect(
    requestFields(
      { questions: [{ id: "b", question: "?", options }] },
      "question",
    ),
  ).toEqual({});
});

it("answers Codex with accept, decline or the collected answers", () => {
  // protects=the bridge's typed decision becomes the exact Codex result; fails_when=an approval is sent as answers or the reverse; no_claim=none beyond protects
  expect(
    requestResult({ kind: "approval" }, { kind: "approval", approved: true }),
  ).toEqual({
    decision: "accept",
  });
  expect(
    requestResult({ kind: "approval" }, { kind: "approval", approved: false }),
  ).toEqual({
    decision: "decline",
  });
  const answers = { q: { answers: ["yes"] } };
  expect(
    requestResult({ kind: "question" }, { kind: "answers", answers }),
  ).toEqual({
    answers,
  });
  expect(() =>
    requestResult({ kind: "question" }, { kind: "approval", approved: true }),
  ).toThrow(/needs answers/);
  expect(() =>
    requestResult({ kind: "approval" }, { kind: "answers", answers }),
  ).toThrow(/needs a decision/);
});

const ELICITATION = "mcpServer/elicitation/request";
// The shape Codex 0.179.0 sends before an MCP tool call that needs approval.
const toolCall = {
  threadId: "session",
  turnId: "turn",
  serverName: "chrome",
  mode: "form",
  message: 'Allow the chrome MCP server to run tool "chrome_javascript"?',
  requestedSchema: { type: "object", properties: {} },
  _meta: {
    codex_approval_kind: "mcp_tool_call",
    tool_params: { code: "return 1" },
  },
};

it("shows an MCP tool call with its server and arguments", () => {
  // protects=the user sees what the tool will run before allowing it; fails_when=the arguments or the server are missing from the card; no_claim=Telegram rendering
  expect(requestKind(ELICITATION, toolCall)).toBe("consent");
  expect(requestFields(toolCall, "consent")).toEqual({
    approvalDetail: [
      toolCall.message,
      "MCP: chrome",
      '{\n  "code": "return 1"\n}',
    ].join("\n"),
  });
  expect(requestFields({ ...toolCall, _meta: null }, "consent")).toEqual({
    approvalDetail: `${toolCall.message}\nMCP: chrome`,
  });
  expect(requestFields({}, "consent")).toEqual({});
  expect(
    requestResult({ kind: "consent" }, { kind: "approval", approved: true }),
  ).toEqual({ action: "accept", content: {}, _meta: null });
  expect(
    requestResult({ kind: "consent" }, { kind: "approval", approved: false }),
  ).toEqual({ action: "decline", content: null, _meta: null });
});

it("refuses what an Allow or Decline card cannot answer", () => {
  // protects=a form that needs data or a link is never accepted without it; fails_when=such a request becomes a card or stays unanswered; no_claim=none beyond protects
  const needsData = {
    ...toolCall,
    requestedSchema: {
      type: "object",
      properties: { name: { type: "string" } },
    },
  };
  const link = { ...toolCall, mode: "url", url: "https://example.com" };
  expect(requestKind(ELICITATION, needsData)).toBeUndefined();
  expect(requestKind(ELICITATION, link)).toBeUndefined();
  expect(requestKind("item/tool/call", {})).toBeUndefined();
  expect(refusal(ELICITATION, 3)).toEqual({
    id: 3,
    result: { action: "decline", content: null, _meta: null },
  });
  expect(refusal("item/tool/call", "a")).toMatchObject({
    id: "a",
    error: { code: -32601 },
  });
});

it("grants exactly the permissions the card shows, for one turn", () => {
  // protects=Allow gives what the user saw and nothing more, Decline gives nothing; fails_when=the grant differs from the card, lasts for the session, or a malformed request becomes a card; no_claim=how Codex enforces the grant
  const method = "item/permissions/requestApproval";
  const fileSystem = {
    read: null,
    write: ["/data"],
    entries: [{ path: { type: "path", path: "/data" }, access: "write" }],
  };
  const params = {
    reason: "Save the report",
    permissions: { network: null, fileSystem, future: { all: true } },
  };
  expect(requestKind(method, params)).toBe("permissions");
  expect(requestFields(params, "permissions")).toEqual({
    approvalDetail: `Save the report\n${JSON.stringify({ fileSystem }, null, 2)}`,
  });
  const request = { kind: "permissions" as const, params };
  expect(requestResult(request, { kind: "approval", approved: true })).toEqual({
    permissions: { fileSystem },
    scope: "turn",
  });
  expect(requestResult(request, { kind: "approval", approved: false })).toEqual(
    { permissions: {}, scope: "turn" },
  );
  const network = { enabled: true };
  expect(requestFields({ permissions: { network } }, "permissions")).toEqual({
    approvalDetail: JSON.stringify({ network }, null, 2),
  });
  expect(requestKind(method, { permissions: "all" })).toBeUndefined();
  expect(requestKind("item/fileChange/requestApproval", {})).toBe("approval");
});

it("refuses a request nested too deeply to write out", () => {
  // protects=no request of the agent can crash the bridge while it writes the card; fails_when=JSON.stringify runs on thousands of levels; no_claim=wide requests, or nesting in command and file approvals, which are not written as JSON
  const nested = (levels: number): unknown =>
    JSON.parse('{"a":'.repeat(levels) + "1" + "}".repeat(levels)) as unknown;
  const consent = (levels: number) => ({
    ...toolCall,
    _meta: { tool_params: nested(levels) },
  });
  const permissions = (levels: number) => ({
    permissions: { network: nested(levels) },
  });
  const method = "item/permissions/requestApproval";
  expect(requestKind(ELICITATION, consent(50))).toBe("consent");
  expect(requestKind(ELICITATION, consent(20000))).toBeUndefined();
  expect(requestKind(method, permissions(50))).toBe("permissions");
  expect(requestKind(method, permissions(20000))).toBeUndefined();
  const question = (levels: number) => ({
    questions: [{ id: "q", question: "Why?", extra: nested(levels) }],
  });
  const ask = "item/tool/requestUserInput";
  expect(requestKind(ask, question(50))).toBe("question");
  expect(requestKind(ask, question(20000))).toBeUndefined();
});

it("refuses a question request it cannot read but keeps a secret one", () => {
  // protects=a malformed question gets an answer at once, and a secret one still reaches the core, which stops the turn; fails_when=the core receives a question without questions and drops the connection; no_claim=what Codex does with the refusal
  const method = "item/tool/requestUserInput";
  const question = { id: "q", question: "Why?" };
  expect(requestKind(method, { questions: [question] })).toBe("question");
  expect(requestKind(method, { questions: [{ isSecret: true }] })).toBe(
    "question",
  );
  for (const params of [{}, { questions: [] }, { questions: [{ id: "q" }] }])
    expect(requestKind(method, params)).toBeUndefined();
});
