import type { AdapterEvent, ApprovalDecision } from "../contract.ts";
import {
  cancelledRequestResult,
  parseAcpRequest,
  requestResult,
  type AcpApprovalRequest,
  type AcpRequest,
} from "./requests.ts";
import type { AcpIncoming, AcpRequestId } from "./transport.ts";

export interface AcpTurnRef {
  id: string;
  generation: number;
  cancelling: boolean;
}

interface PendingRequest {
  id: AcpRequestId;
  request: AcpRequest;
  generation: number;
}

type Emit = (
  event: Omit<AdapterEvent, "sessionId" | "cursor" | "turnId">,
) => void;
type Respond = (id: AcpRequestId, result: unknown) => Promise<void>;
type Reject = (
  id: AcpRequestId,
  code: number,
  message: string,
) => Promise<void>;

/** Tracks ACP requests which await a Telegram decision. */
export class AcpPendingRequests {
  private readonly requests = new Map<string, PendingRequest>();

  get size(): number {
    return this.requests.size;
  }

  clear(): void {
    this.requests.clear();
  }

  async receive(
    message: AcpIncoming,
    id: AcpRequestId,
    sessionId: string | undefined,
    turn: AcpTurnRef | undefined,
    allowTool:
      ((tool: AcpApprovalRequest["tool"]) => Promise<boolean>) | undefined,
    respond: Respond,
    reject: Reject,
    emit: Emit,
    isCurrent: (turn: AcpTurnRef, generation: number) => boolean,
  ): Promise<void> {
    const request = parseAcpRequest(message.method, message.params);
    if (!request) return reject(id, -32602, "Unsupported ACP request");
    if (!turn || turn.cancelling || request.sessionId !== sessionId)
      return respond(id, cancelledRequestResult(request));
    const generation = turn.generation;
    const requestId = `${turn.id}/${String(generation)}/${typeof id}/${String(id)}`;
    if (this.requests.has(requestId)) return;
    if (!(await toolAllowed(request, allowTool)))
      return respond(
        id,
        requestResult(request, { kind: "approval", approved: false }),
      );
    if (!isCurrent(turn, generation))
      return respond(id, cancelledRequestResult(request));
    this.requests.set(requestId, { id, request, generation });
    emit(
      request.kind === "question"
        ? {
            kind: "question-requested",
            requestId,
            questions: request.questions,
          }
        : {
            kind: "approval-requested",
            requestId,
            approvalDetail: request.approvalDetail,
          },
    );
  }

  async approve(
    decision: ApprovalDecision,
    turn: AcpTurnRef | undefined,
    respond: Respond,
    emit: Emit,
  ): Promise<void> {
    const pending = this.requests.get(decision.requestId);
    if (
      !turn ||
      turn.cancelling ||
      pending?.generation !== turn.generation ||
      !decision.requestId.startsWith(`${turn.id}/`)
    )
      throw new Error("ACP request is no longer pending");
    const result = requestResult(pending.request, decision.decision);
    this.requests.delete(decision.requestId);
    try {
      await respond(pending.id, result);
    } catch (error) {
      this.requests.set(decision.requestId, pending);
      throw error;
    }
    emit({ kind: "approval-resolved", requestId: decision.requestId });
  }

  resolve(
    maxGeneration: number,
    answerCancelled: boolean,
    respond: Respond,
    emit: Emit,
  ): void {
    for (const [requestId, pending] of this.requests) {
      if (pending.generation > maxGeneration) continue;
      this.requests.delete(requestId);
      emit({ kind: "approval-resolved", requestId });
      if (answerCancelled)
        void respond(pending.id, cancelledRequestResult(pending.request)).catch(
          () => undefined,
        );
    }
  }
}

async function toolAllowed(
  request: AcpRequest,
  allowTool:
    ((tool: AcpApprovalRequest["tool"]) => Promise<boolean>) | undefined,
): Promise<boolean> {
  if (request.kind !== "approval" || !allowTool) return true;
  try {
    return await allowTool(request.tool);
  } catch {
    return false;
  }
}
