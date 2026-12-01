import { expect, it, vi } from "vitest";
import { openAcpSession } from "../../../src/adapters/agy-acp/session.ts";
import { AcpRpcError } from "../../../src/adapters/agy-acp/transport.ts";

const initialized = { protocolVersion: 1 };

it("loads after agy's exact retry-or-load resume hint", async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce(initialized)
    .mockRejectedValueOnce(
      new AcpRpcError(
        "Failed to read session UUID; retry, or load it with session/load",
        -32603,
      ),
    )
    .mockResolvedValueOnce({ sessionId: "saved" });
  await expect(
    openAcpSession({ call } as never, "/workspace", "saved"),
  ).resolves.toEqual({ sessionId: "saved", configOptions: undefined });
  expect(call.mock.calls.map((args) => String(args[0]))).toEqual([
    "initialize",
    "session/resume",
    "session/load",
  ]);
});

it("does not load for another resume failure", async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce(initialized)
    .mockRejectedValueOnce(new AcpRpcError("busy", -32603));
  await expect(
    openAcpSession({ call } as never, "/workspace", "saved"),
  ).rejects.toThrow("busy");
  expect(call).toHaveBeenCalledTimes(2);
});
