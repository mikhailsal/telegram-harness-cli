import { RpcError, type ProtocolTransport } from "./transport.ts";

/** Codex ends only the model's answer on an interrupt. The shell command the
 * turn was running continues until its background terminals are cleaned. */
export async function interruptTurn(
  transport: ProtocolTransport,
  threadId: string,
  turnId: string,
): Promise<void> {
  await transport.call("turn/interrupt", { threadId, turnId });
  try {
    await transport.call("thread/backgroundTerminals/clean", { threadId });
  } catch (error) {
    // The turn itself has stopped; an older Codex has no such method.
    if (!(error instanceof RpcError)) throw error;
  }
}
