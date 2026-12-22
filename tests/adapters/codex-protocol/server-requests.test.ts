import { createServer } from "node:http";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { expect, it } from "vitest";
import type { AdapterEvent } from "../../../src/adapters/contract.ts";
import { ProtocolAdapter } from "../../../src/adapters/codex-protocol/index.ts";

interface Message {
  id?: string | number;
  method?: string;
  result?: unknown;
  error?: unknown;
}
function parse(raw: RawData): Message {
  const bytes = Array.isArray(raw)
    ? Buffer.concat(raw)
    : raw instanceof ArrayBuffer
      ? Buffer.from(raw)
      : raw;
  return JSON.parse(bytes.toString("utf8")) as Message;
}
// Answers the bridge's calls and acknowledges its answers, as Codex does.
function reply(message: Message): object | undefined {
  if (message.id === undefined) return undefined;
  if (message.method)
    return {
      id: message.id,
      result:
        message.method === "thread/turns/list"
          ? { data: [], nextCursor: null }
          : {},
    };
  return {
    method: "serverRequest/resolved",
    params: { threadId: "session", requestId: message.id },
  };
}
async function* emptyEvents(): AsyncGenerator<AdapterEvent> {
  // A client that never reads events, such as `thc attach`.
}
async function setup(observing = true) {
  const root = await mkdtemp(join(tmpdir(), "thc-server-requests-"));
  // Keep the socket isolated in TMPDIR while using a short kernel pathname.
  const socketDirectory = await open(root, "r");
  const path = `/proc/self/fd/${String(socketDirectory.fd)}/socket`;
  const server = createServer();
  const ws = new WebSocketServer({ server });
  const answers: Message[] = [];
  let client: WebSocket | undefined;
  ws.on("connection", (socket) => {
    client = socket;
    socket.on("message", (raw) => {
      const message = parse(raw);
      if (!message.method) answers.push(message);
      const response = reply(message);
      if (response) socket.send(JSON.stringify(response));
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  const adapter = new ProtocolAdapter({
    socketPath: path,
    cwd: root,
    sessionId: "session",
  });
  await adapter.reconcile();
  return {
    adapter,
    answers,
    events: (observing ? adapter.observe() : emptyEvents())[
      Symbol.asyncIterator
    ](),
    send: (message: object): void => {
      client?.send(JSON.stringify(message));
    },
    async close() {
      await adapter.close();
      for (const socket of ws.clients) socket.terminate();
      ws.close();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      await socketDirectory.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}
const toolCall = {
  threadId: "session",
  turnId: null,
  serverName: "chrome",
  environmentId: null,
  mode: "form",
  message: "Allow the tool?",
  requestedSchema: { type: "object", properties: {} },
  _meta: { tool_params: { code: "1" } },
};

it.each([
  [true, { action: "accept", content: {}, _meta: null }],
  [false, { action: "decline", content: null, _meta: null }],
])(
  "relays an MCP tool approval without a turn ID (allowed: %s)",
  async (approved, result) => {
    // protects=an MCP approval reaches the core and its answer reaches Codex; fails_when=a null turnId drops the request and the turn waits forever; no_claim=a real Codex daemon
    const f = await setup();
    try {
      f.send({
        id: 7,
        method: "mcpServer/elicitation/request",
        params: toolCall,
      });
      const event = (await f.events.next()).value as object;
      expect(event).toMatchObject({
        kind: "approval-requested",
        requestId: "7",
        approvalDetail: 'Allow the tool?\nMCP: chrome\n{\n  "code": "1"\n}',
      });
      expect(event).not.toHaveProperty("turnId");
      await f.adapter.approve({
        requestId: "7",
        decision: { kind: "approval", approved },
      });
      expect(f.answers).toEqual([{ id: 7, result }]);
    } finally {
      await f.close();
    }
  },
);

it("refuses requests it cannot show and leaves other clients' requests alone", async () => {
  // protects=no server request of this session stays unanswered; fails_when=an unknown method is dropped in silence, or a request of another thread gets an answer; no_claim=what Codex does with the refusal
  const f = await setup();
  try {
    f.send({ id: 1, method: "item/tool/call", params: { threadId: "other" } });
    f.send({ id: 2, method: "account/refresh", params: {} });
    f.send({
      id: 3,
      method: "item/tool/call",
      params: { threadId: "session" },
    });
    expect((await f.events.next()).value).toMatchObject({
      kind: "request-refused",
      text: "item/tool/call",
    });
    expect((await f.events.next()).value).toMatchObject({
      kind: "approval-resolved",
      requestId: "3",
    });
    f.send({
      id: 4,
      method: "mcpServer/elicitation/request",
      params: { ...toolCall, mode: "url", url: "https://example.com" },
    });
    expect((await f.events.next()).value).toMatchObject({
      kind: "request-refused",
      text: "mcpServer/elicitation/request",
    });
    expect((await f.events.next()).value).toMatchObject({
      kind: "approval-resolved",
      requestId: "4",
    });
    expect(f.answers).toMatchObject([
      { id: 3, error: { code: -32601 } },
      { id: 4, result: { action: "decline" } },
    ]);
  } finally {
    await f.close();
  }
});

it("sends the requested permissions back when they are allowed", async () => {
  // protects=Allow on a permissions card reaches Codex as a grant; fails_when=the adapter loses the request before the answer or sends a plain decision; no_claim=a real Codex daemon
  const f = await setup();
  try {
    const permissions = { network: { enabled: true }, fileSystem: null };
    f.send({
      id: 9,
      method: "item/permissions/requestApproval",
      params: { threadId: "session", turnId: "turn", permissions },
    });
    expect((await f.events.next()).value).toMatchObject({
      kind: "approval-requested",
      requestId: "9",
      approvalDetail: f.adapter.requestDetail("9"),
    });
    expect(f.adapter.requestDetail("9")).toContain("network");
    expect(f.adapter.requestDetail("8")).toBeUndefined();
    await f.adapter.approve({
      requestId: "9",
      decision: { kind: "approval", approved: true },
    });
    expect(f.answers).toEqual([
      {
        id: 9,
        result: { permissions: { network: { enabled: true } }, scope: "turn" },
      },
    ]);
  } finally {
    await f.close();
  }
});

it("leaves an unsupported request to other clients until it reads events", async () => {
  // protects=`thc attach` and `thc doctor` do not answer for the terminal, and the bridge still refuses what arrived before it began to read; fails_when=a client that only reconciled sends a refusal, or a request answered elsewhere is refused late; no_claim=the order in which Codex accepts answers
  const f = await setup(false);
  try {
    const params = { threadId: "session" };
    f.send({ id: 1, method: "item/tool/call", params });
    f.send({ id: 2, method: "item/tool/call", params });
    f.send({
      method: "serverRequest/resolved",
      params: { ...params, requestId: 1 },
    });
    // The reply to this call proves that the messages above were handled.
    await f.adapter.reconcile();
    expect(f.answers).toEqual([]);
    const events = f.adapter.observe()[Symbol.asyncIterator]();
    expect((await events.next()).value).toMatchObject({
      kind: "approval-resolved",
      requestId: "1",
    });
    expect((await events.next()).value).toMatchObject({
      kind: "request-refused",
      cursor: "request/2/refused",
    });
    expect((await events.next()).value).toMatchObject({
      kind: "approval-resolved",
      requestId: "2",
    });
    expect(f.answers).toMatchObject([{ id: 2, error: { code: -32601 } }]);
  } finally {
    await f.close();
  }
});
