import type { AdapterEvent } from "../contract.ts";
import { acpUpdate } from "./events.ts";
import { AcpPendingRequests, type AcpTurnRef } from "./pending.ts";
import type { AcpApprovalRequest } from "./requests.ts";
import type { AcpIncoming, AcpRequestId } from "./transport.ts";

interface ReceivingTurn extends AcpTurnRef {
  chunks: string[];
}

export function receiveAcpMessage(options: {
  message: AcpIncoming;
  sessionId: string | undefined;
  ready: boolean;
  turn: ReceivingTurn | undefined;
  requests: AcpPendingRequests;
  allowTool:
    ((tool: AcpApprovalRequest["tool"]) => Promise<boolean>) | undefined;
  respond: (id: AcpRequestId, result: unknown) => Promise<void>;
  reject: (id: AcpRequestId, code: number, detail: string) => Promise<void>;
  updateSettings: (options: unknown) => void;
  emit: (
    turn: ReceivingTurn,
    event: Omit<AdapterEvent, "sessionId" | "cursor" | "turnId">,
  ) => void;
  isCurrent: (turn: AcpTurnRef, generation: number) => boolean;
}): void {
  const { message, sessionId, turn } = options;
  if (message.id !== undefined) {
    void options.requests
      .receive(
        message,
        message.id,
        sessionId,
        turn,
        options.allowTool,
        options.respond,
        options.reject,
        (event) => {
          if (turn) options.emit(turn, event);
        },
        options.isCurrent,
      )
      .catch(() => undefined);
    return;
  }
  if (message.method !== "session/update" || !sessionId) return;
  const update = acpUpdate(message.params, sessionId);
  if (update?.kind === "settings") options.updateSettings(update.options);
  if (!options.ready || !turn) return;
  if (update?.kind === "chunk") turn.chunks.push(update.text);
  if (update?.kind === "progress")
    options.emit(turn, { kind: "progress", progress: update.progress });
}
