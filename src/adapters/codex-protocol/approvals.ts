import { AnswerNotSentError } from "../contract.ts";
import type { ApprovalDecision, LiveRequest } from "../contract.ts";
import { requestResult } from "./requests.ts";
import type { RequestKind } from "./requests.ts";

interface Request extends LiveRequest {
  id: string | number;
  kind: RequestKind;
  params: unknown;
}

/** The requests Codex waits on, and the answers it has not confirmed yet. */
export class Approvals {
  private readonly send: (message: Record<string, unknown>) => void;
  private readonly requests = new Map<string, Request>();
  private readonly sent: Set<string>;
  private readonly waiters = new Map<
    string,
    { resolve: () => void; reject: (error: Error) => void }
  >();
  /** `uncertain`: requests whose answer may have reached Codex before. */
  constructor(
    send: (message: Record<string, unknown>) => void,
    uncertain: readonly string[] = [],
  ) {
    this.send = send;
    this.sent = new Set(uncertain);
  }
  add(request: Request): void {
    this.requests.set(String(request.id), request);
  }
  live(requestId: string): LiveRequest | undefined {
    return this.requests.get(requestId);
  }
  async answer({ requestId, decision }: ApprovalDecision): Promise<void> {
    if (this.sent.has(requestId)) throw new Error("Approval is not pending");
    const request = this.requests.get(requestId);
    if (!request) throw new AnswerNotSentError("Approval is not pending");
    const result = requestResult(request, decision);
    this.sent.add(requestId);
    const resolved = new Promise<void>((resolve, reject) =>
      this.waiters.set(requestId, { resolve, reject }),
    );
    try {
      this.send({ id: request.id, result });
    } catch {
      this.waiters.delete(requestId);
      this.sent.delete(requestId);
      throw new AnswerNotSentError("Protocol disconnected before the answer");
    }
    return resolved;
  }
  resolve(requestId: string): void {
    this.requests.delete(requestId);
    this.sent.delete(requestId);
    this.waiters.get(requestId)?.resolve();
    this.waiters.delete(requestId);
  }
  disconnected(): void {
    this.requests.clear();
    for (const waiter of this.waiters.values())
      waiter.reject(
        new Error(
          "Disconnected before approval acknowledgement; reconcile before retry",
        ),
      );
    this.waiters.clear();
  }
}
