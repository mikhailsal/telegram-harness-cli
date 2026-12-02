import type { AdapterEvent } from "../contract.ts";
import { acpUpdate } from "./events.ts";
import { AcpPendingRequests, type AcpTurnRef } from "./pending.ts";
import type { AcpApprovalRequest } from "./requests.ts";
import type { AcpSettings } from "./settings.ts";
import type { AcpIncoming, AcpTransport } from "./transport.ts";
import type { AcpActiveTurn } from "./turn-state.ts";

export function receiveAcpMessage(options: {
  message: AcpIncoming;
  sessionId: string | undefined;
  ready: boolean;
  turn: AcpActiveTurn | undefined;
  requests: AcpPendingRequests;
  allowTool:
    ((tool: AcpApprovalRequest["tool"]) => Promise<boolean>) | undefined;
  transport: AcpTransport;
  settings: AcpSettings;
  emit: (
    turn: AcpActiveTurn,
    event: Omit<AdapterEvent, "sessionId" | "cursor" | "turnId">,
  ) => void;
  isCurrent: (turn: AcpTurnRef, generation: number) => boolean;
}): void {
  const { message, sessionId, turn, transport } = options;
  if (message.id !== undefined) {
    if (turn) markActivity(turn);
    void options.requests
      .receive(
        message,
        message.id,
        sessionId,
        turn,
        options.allowTool,
        (id, result) => transport.respond(id, result),
        (id, code, detail) => transport.reject(id, code, detail),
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
  if (update?.kind === "settings") {
    options.settings.update(update.options);
    return;
  }
  if (!options.ready || !turn) return;
  markActivity(turn);
  if (update?.kind === "chunk") turn.chunks.push(update.text);
  if (update?.kind === "progress")
    options.emit(turn, { kind: "progress", progress: update.progress });
}

function markActivity(turn: AcpActiveTurn): void {
  // ACP notifications identify the session, so activity during steering can
  // belong to either prompt. Preserve both when the outcome is uncertain.
  turn.touched.add(turn.generation);
  if (turn.steering) turn.touched.add(turn.steering.generation);
}
