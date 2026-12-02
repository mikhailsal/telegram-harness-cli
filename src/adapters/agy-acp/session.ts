import { z } from "zod";
import { AcpRpcError, type AcpTransport } from "./transport.ts";

const initializeResult = z.object({ protocolVersion: z.literal(1) });
const sessionResult = z.object({
  sessionId: z.string().min(1),
  configOptions: z.unknown().optional(),
});
const restoredOptions = sessionResult.partial();

export async function openAcpSession(
  transport: AcpTransport,
  cwd: string,
  sessionId: string | undefined,
): Promise<z.infer<typeof sessionResult>> {
  await initializeAcp(transport);
  const params = { cwd, mcpServers: [] };
  if (sessionId) return restoreSession(transport, { ...params, sessionId });
  return sessionResult.parse(await transport.call("session/new", params));
}

export function requireAcpSession(
  ready: boolean,
  sessionId: string | undefined,
): string {
  if (!ready || !sessionId)
    throw new Error("Open the ACP session before submitting");
  return sessionId;
}

/** Performs only the ACP protocol handshake, without opening a conversation. */
export async function initializeAcp(transport: AcpTransport): Promise<void> {
  initializeResult.parse(
    await transport.call("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {} },
      },
      clientInfo: { name: "telegram-harness-cli", version: "0.0.0" },
    }),
  );
}

async function restoreSession(
  transport: AcpTransport,
  params: { cwd: string; mcpServers: never[]; sessionId: string },
): Promise<z.infer<typeof sessionResult>> {
  const value = await transport
    .call("session/resume", params)
    .catch((error: unknown) => {
      if (!canLoadAfterResumeFailure(error)) throw error;
      // Load replays saved history while the adapter is still opening.
      return transport.call("session/load", params);
    });
  const result = restoredOptions.parse(value);
  if (result.sessionId && result.sessionId !== params.sessionId)
    throw new Error("ACP resumed a different session");
  return { sessionId: params.sessionId, configOptions: result.configOptions };
}

function canLoadAfterResumeFailure(error: unknown): boolean {
  return (
    error instanceof AcpRpcError &&
    (error.code === -32601 ||
      (error.code === -32603 &&
        error.message ===
          "Failed to read session UUID; retry, or load it with session/load"))
  );
}
