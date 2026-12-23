import { createServer } from "node:http";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { expect, it } from "vitest";
import { InputNotSentError } from "../../../src/adapters/contract.ts";
import { ProtocolAdapter } from "../../../src/adapters/codex-protocol/index.ts";
import { ProtocolTransport } from "../../../src/adapters/codex-protocol/transport.ts";
import { parseConfig } from "../../../src/core/config.ts";
import { codexHarness } from "../../../src/harnesses/codex.ts";

const input = { correlationId: "waiting", text: "hello" };

// Answers every request, except that a `silent` method drops the connection.
function answer(ws: WebSocketServer, silent: string[]): string[] {
  const methods: string[] = [];
  ws.on("connection", (socket: WebSocket) => {
    socket.on("message", (data: Buffer) => {
      const { id, method } = JSON.parse(data.toString("utf8")) as {
        id?: string;
        method: string;
      };
      methods.push(method);
      if (silent.includes(method)) {
        socket.terminate();
        return;
      }
      if (!id) return;
      const result =
        method === "thread/turns/list"
          ? { data: [], nextCursor: null }
          : { turn: { id: "turn" } };
      socket.send(JSON.stringify({ id, result }));
    });
  });
  return methods;
}
async function setup(silent: string[] = []) {
  const directory = await mkdtemp(join(tmpdir(), "thc-not-sent-"));
  // Keep the socket in TMPDIR without exceeding Linux's Unix-socket path limit.
  const socketDirectory = await open(directory, "r");
  const path = `/proc/self/fd/${String(socketDirectory.fd)}/socket`;
  const server = createServer();
  const ws = new WebSocketServer({ server });
  const methods = answer(ws, silent);
  await new Promise<void>((resolve) => server.listen(path, resolve));
  const adapter = new ProtocolAdapter({
    socketPath: path,
    cwd: directory,
    sessionId: "session",
  });
  await adapter.reconcile();
  return {
    adapter,
    methods,
    async drop() {
      const events = adapter.observe()[Symbol.asyncIterator]();
      for (const socket of ws.clients) socket.terminate();
      await events.next();
    },
    async cleanup() {
      await adapter.close();
      for (const socket of ws.clients) socket.terminate();
      ws.close();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      await socketDirectory.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

it("reports input as unsent after a disconnect and takes it again", async () => {
  const f = await setup();
  try {
    await f.drop();
    await expect(f.adapter.submit(input)).rejects.toThrow(InputNotSentError);
    await expect(f.adapter.steer(input, "turn")).rejects.toThrow(
      InputNotSentError,
    );
    expect(f.methods).not.toContain("turn/start");
    expect(f.methods).not.toContain("turn/steer");
    await f.adapter.reconcile();
    await expect(f.adapter.submit(input)).resolves.toEqual({ turnId: "turn" });
  } finally {
    await f.cleanup();
  }
});
it("does not call input unsent once it left", async () => {
  const f = await setup(["turn/start"]);
  try {
    await expect(f.adapter.submit(input)).rejects.toThrow("may be unknown");
    await expect(f.adapter.submit(input)).rejects.toThrow("already submitted");
  } finally {
    await f.cleanup();
  }
});
it("reports input as unsent while the socket is closing", async () => {
  const f = await setup();
  try {
    // close() only starts the handshake, so the adapter still looks ready.
    (Reflect.get(f.adapter, "transport") as ProtocolTransport).close();
    await expect(f.adapter.submit(input)).rejects.toThrow(InputNotSentError);
    expect(f.methods).not.toContain("turn/start");
  } finally {
    await f.cleanup();
  }
});
it("still lets a closed connection start the Codex service", () => {
  const transport = new ProtocolTransport(
    () => undefined,
    () => undefined,
  );
  let failure: unknown;
  try {
    transport.send({ method: "initialized" });
  } catch (error) {
    failure = error;
  }
  const config = parseConfig({
    token: { env: "TOKEN" },
    allowlist: [1],
    sandbox: "read-only",
    codex: { adapter: "protocol", daemon_autostart: true },
  });
  expect(codexHarness.mayStartService(failure, config)).toBe(true);
});
