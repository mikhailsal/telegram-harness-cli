import { expect, it, vi } from "vitest";
import { interruptTurn } from "../../../src/adapters/codex-protocol/interrupt.ts";
import {
  DisconnectedError,
  ProtocolTransport,
  RpcError,
} from "../../../src/adapters/codex-protocol/transport.ts";

function setup() {
  const transport = new ProtocolTransport(
    () => undefined,
    () => undefined,
  );
  return { transport, call: vi.spyOn(transport, "call").mockResolvedValue({}) };
}
it("ends the shell commands of the thread after the turn", async () => {
  const { transport, call } = setup();
  await interruptTurn(transport, "thread", "turn");
  expect(call.mock.calls).toEqual([
    ["turn/interrupt", { threadId: "thread", turnId: "turn" }],
    ["thread/backgroundTerminals/clean", { threadId: "thread" }],
  ]);
});
it("accepts a Codex that cannot clean background terminals", async () => {
  const { transport, call } = setup();
  call
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce(new RpcError("unknown method", -32600));
  await expect(
    interruptTurn(transport, "thread", "turn"),
  ).resolves.toBeUndefined();
});
it("reports a refused interrupt and a lost connection", async () => {
  const { transport, call } = setup();
  call.mockRejectedValueOnce(new RpcError("no active turn", -32600));
  await expect(interruptTurn(transport, "thread", "turn")).rejects.toThrow(
    "no active turn",
  );
  expect(call).toHaveBeenCalledTimes(1);
  call.mockResolvedValueOnce({}).mockRejectedValueOnce(new DisconnectedError());
  await expect(
    interruptTurn(transport, "thread", "turn"),
  ).rejects.toBeInstanceOf(DisconnectedError);
});
