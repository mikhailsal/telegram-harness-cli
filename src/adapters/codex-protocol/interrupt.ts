import { CommandsNotStoppedError } from "../contract.ts";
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
    if (!isUnknownMethod(error)) throw new CommandsNotStoppedError(error);
  }
}

/** An older Codex has no such method. It answers with the code of any invalid
 * request, so only the text tells the difference. */
function isUnknownMethod(error: unknown): boolean {
  return (
    error instanceof RpcError &&
    (error.code === -32601 || /unknown variant/iu.test(error.message))
  );
}
