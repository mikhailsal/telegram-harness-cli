import type {
  AdapterAttachment,
  AdapterCapability,
  AdapterEvent,
  AdapterInput,
  AdapterSession,
  ApprovalDecision,
  HarnessAdapter,
  HarnessModel,
  HarnessSettings,
  UsageGroup,
} from "../contract.ts";
import { EventQueue } from "../event-queue.ts";
import { ProtocolTransport, RpcError } from "./transport.ts";
import { CompactRejectedError, SteerRejectedError } from "../contract.ts";
import { historyEvents, itemEvent } from "./events.ts";
import { readHistory, readPendingState } from "./thread.ts";
import { listModels, readSettings, turnErrorEvent } from "./settings.ts";
import { readCodexUsage } from "./usage.ts";
import { itemProgress, ReasoningProgress } from "./progress.ts";
import type { Notification } from "./schema.ts";
import { requestFields, requestKind, requestResult } from "./requests.ts";
import { Refusals } from "./refusals.ts";
import type { RequestKind } from "./requests.ts";
import {
  commandResult,
  notification,
  threadResult,
  turnResult,
} from "./schema.ts";

export interface ProtocolOptions {
  socketPath: string;
  cwd: string;
  sessionId?: string;
  sandbox?: string;
  approvalPolicy?: string;
  codexPath?: string;
  uncertainCorrelationIds?: readonly string[];
  uncertainApprovalIds?: readonly string[];
}
export interface CommandContext {
  cwd: string;
  env: Record<string, string | null>;
  sandboxPolicy: Record<string, unknown>;
}
export class ProtocolAdapter implements HarnessAdapter {
  readonly capabilities: ReadonlySet<AdapterCapability> = new Set([
    "submit",
    "observe",
    "interrupt",
    "approve",
    "reconcile",
    "newSession",
    "attach",
    "steer",
    "compact",
    "configure",
  ]);
  private readonly options: ProtocolOptions;
  private readonly queue = new EventQueue<AdapterEvent>();
  private readonly transport: ProtocolTransport;
  private sessionId: string | undefined;
  private connected = false;
  private ready = false;
  private readonly submitted = new Set<string>();
  private readonly emitted = new Set<string>();
  private readonly reasoning = new ReasoningProgress();
  private readonly approvals = new Map<
    string,
    { id: string | number; kind: RequestKind; params: unknown }
  >();
  private readonly refusals = new Refusals((message) => {
    this.transport.send(message);
  }, this.queue);
  private readonly sentApprovals = new Set<string>();
  private readonly approvalWaiters = new Map<
    string,
    { resolve: () => void; reject: (error: Error) => void }
  >();
  constructor(options: ProtocolOptions) {
    this.options = options;
    this.sessionId = options.sessionId;
    for (const id of options.uncertainCorrelationIds ?? [])
      this.submitted.add(id);
    for (const id of options.uncertainApprovalIds ?? [])
      this.sentApprovals.add(id);
    this.transport = new ProtocolTransport(
      (message) => {
        this.handle(message);
      },
      () => {
        this.disconnected();
      },
    );
  }
  private async connect(): Promise<void> {
    if (this.connected) return;
    await this.transport.connect(this.options.socketPath);
    try {
      if (this.sessionId)
        await this.transport.call("thread/resume", {
          threadId: this.sessionId,
        });
      this.connected = true;
    } catch (error) {
      this.transport.close();
      throw error;
    }
  }
  async newSession(): Promise<AdapterSession> {
    await this.connect();
    const result = threadResult.parse(
      await this.transport.call("thread/start", {
        cwd: this.options.cwd,
        sandbox: this.options.sandbox ?? "workspace-write",
        approvalPolicy: this.options.approvalPolicy ?? "on-request",
      }),
    );
    this.sessionId = result.thread.id;
    this.submitted.clear();
    this.ready = true;
    return { id: result.thread.id };
  }
  async submit(input: AdapterInput): Promise<{ turnId?: string }> {
    if (!this.ready || !this.sessionId)
      throw new Error("Reconcile the active session before submitting");
    if (this.submitted.has(input.correlationId))
      throw new Error("Correlation ID already submitted or observed");
    this.submitted.add(input.correlationId);
    const result = await this.transport.call("turn/start", {
      threadId: this.sessionId,
      clientUserMessageId: input.correlationId,
      input: [{ type: "text", text: input.text, text_elements: [] }],
      ...input.settings,
    });
    return { turnId: turnResult.parse(result).turn.id };
  }
  async steer(input: AdapterInput, turnId: string): Promise<void> {
    if (!this.ready || !this.sessionId)
      throw new Error("Reconcile the active session before steering");
    if (this.submitted.has(input.correlationId))
      throw new Error("Correlation ID already submitted or observed");
    this.submitted.add(input.correlationId);
    try {
      await this.transport.call("turn/steer", {
        threadId: this.sessionId,
        expectedTurnId: turnId,
        clientUserMessageId: input.correlationId,
        input: [{ type: "text", text: input.text, text_elements: [] }],
      });
    } catch (error) {
      if (
        error instanceof RpcError &&
        error.code === -32600 &&
        error.message === "no active turn to steer"
      ) {
        this.submitted.delete(input.correlationId);
        throw new SteerRejectedError();
      }
      throw error;
    }
  }
  async compact(): Promise<void> {
    if (!this.ready || !this.sessionId) throw new Error("Session is not ready");
    try {
      await this.transport.call("thread/compact/start", {
        threadId: this.sessionId,
      });
    } catch (error) {
      if (
        error instanceof RpcError &&
        [-32600, -32601, -32602].includes(error.code ?? 0)
      )
        throw new CompactRejectedError();
      throw error;
    }
  }
  observe(): AsyncIterable<AdapterEvent> {
    this.refusals.start();
    return this.queue;
  }
  async interrupt(turnId: string): Promise<void> {
    if (!this.ready || !this.sessionId) throw new Error("Session is not ready");
    await this.transport.call("turn/interrupt", {
      threadId: this.sessionId,
      turnId,
    });
  }
  async approve(decision: ApprovalDecision): Promise<void> {
    if (!this.ready) throw new Error("Session is not ready");
    const request = this.approvals.get(decision.requestId);
    if (request === undefined || this.sentApprovals.has(decision.requestId))
      throw new Error("Approval is not pending");
    const result = requestResult(request, decision.decision);
    this.sentApprovals.add(decision.requestId);
    const resolved = new Promise<void>((resolve, reject) =>
      this.approvalWaiters.set(decision.requestId, { resolve, reject }),
    );
    try {
      this.transport.send({ id: request.id, result });
    } catch (error) {
      this.approvalWaiters.delete(decision.requestId);
      throw error;
    }
    return resolved;
  }
  requestDetail(requestId: string): string | undefined {
    const request = this.approvals.get(requestId);
    if (!request) return undefined;
    return requestFields(request.params, request.kind).approvalDetail ?? "";
  }
  async reconcile(cursor?: string): Promise<AdapterEvent[]> {
    this.ready = false;
    await this.connect();
    if (!this.sessionId) throw new Error("No session to reconcile");
    const events = await readHistory(this.transport, this.sessionId);
    for (const event of events)
      if (event.correlationId) this.submitted.add(event.correlationId);
    const index =
      cursor === undefined
        ? -1
        : events.findIndex((event) => event.cursor === cursor);
    if (cursor !== undefined && index < 0)
      throw new Error("History cursor not found; full reconciliation required");
    this.ready = true;
    return events.slice(index + 1);
  }
  async pendingState(): Promise<"none" | "some" | "unknown"> {
    if (!this.connected || !this.sessionId) return "unknown";
    return readPendingState(this.transport, this.sessionId);
  }
  async listModels(signal: AbortSignal): Promise<HarnessModel[]> {
    if (!this.ready) throw new Error("Session is not ready");
    return await listModels(this.transport, signal);
  }
  async currentSettings(signal: AbortSignal): Promise<HarnessSettings> {
    if (!this.ready || !this.sessionId) throw new Error("Session is not ready");
    return await readSettings(this.transport, this.sessionId, signal);
  }
  async readUsage(signal: AbortSignal): Promise<UsageGroup[]> {
    if (!this.ready) throw new Error("Session is not ready");
    return readCodexUsage(this.transport, signal);
  }
  async commandExec(
    command: string[],
    context: CommandContext,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    if (!this.ready || !this.sessionId) throw new Error("Session is not ready");
    if (!command.length || !context.cwd || !context.sandboxPolicy.type)
      throw new Error(
        "Command, cwd, environment and sandbox policy are required",
      );
    return commandResult.parse(
      await this.transport.call("command/exec", { command, ...context }),
    );
  }
  attach(): Promise<AdapterAttachment> {
    if (!this.sessionId) throw new Error("No active session");
    return Promise.resolve({
      command: this.options.codexPath ?? "codex",
      args: [
        "--remote",
        `unix://${this.options.socketPath}`,
        "resume",
        this.sessionId,
      ],
    });
  }
  close(): Promise<void> {
    this.ready = false;
    this.transport.close();
    this.queue.close();
    return Promise.resolve();
  }
  private handle(raw: unknown): void {
    const parsed = notification.safeParse(raw);
    if (
      !parsed.success ||
      !this.sessionId ||
      parsed.data.params.threadId !== this.sessionId
    )
      return;
    const message = parsed.data;
    if (message.id !== undefined) {
      this.serverRequest(message, message.id);
      return;
    }
    if (
      message.method === "serverRequest/resolved" &&
      message.params.requestId !== undefined
    ) {
      this.approvalResolved(message.params.requestId);
      return;
    }
    this.handleTurn(message);
  }
  private serverRequest(message: Notification, id: string | number): void {
    if (!this.sessionId) return;
    const kind = requestKind(message.method, message.params);
    const requestId = String(id);
    if (!kind) {
      this.refusals.add(this.sessionId, message.method, id);
      return;
    }
    this.approvals.set(requestId, { id, kind, params: message.params });
    this.queue.push({
      kind: kind === "question" ? "question-requested" : "approval-requested",
      sessionId: this.sessionId,
      cursor: `approval/${requestId}`,
      ...(message.params.turnId ? { turnId: message.params.turnId } : {}),
      requestId,
      ...requestFields(message.params, kind),
    });
  }
  private approvalResolved(id: string | number): void {
    const requestId = String(id);
    this.refusals.drop(id);
    this.approvals.delete(requestId);
    this.sentApprovals.delete(requestId);
    this.approvalWaiters.get(requestId)?.resolve();
    this.approvalWaiters.delete(requestId);
    if (!this.sessionId) return;
    this.queue.push({
      kind: "approval-resolved",
      sessionId: this.sessionId,
      cursor: `approval/${requestId}/resolved`,
      requestId,
    });
  }
  private handleTurn(message: Notification): void {
    if (!this.sessionId) return;
    if (
      message.method === "turn/started" ||
      message.method === "turn/completed"
    ) {
      this.handleTurnStatus(message);
    } else if (message.method === "item/started") {
      this.handleItemStarted(message);
    } else if (message.method === "item/reasoning/summaryTextDelta") {
      const progress = this.reasoning.update(this.sessionId, message);
      if (progress) this.queue.push(progress);
    } else if (message.method === "item/completed") {
      this.handleItem(message);
    } else {
      const event = turnErrorEvent(this.sessionId, message);
      if (event) this.emit(event);
    }
  }
  private handleItemStarted(message: Notification): void {
    const { item, turnId } = message.params;
    if (!this.sessionId || !item || !turnId) return;
    const progress = itemProgress(this.sessionId, turnId, item);
    if (progress) this.queue.push(progress);
  }
  private handleTurnStatus(message: Notification): void {
    if (!this.sessionId || !message.params.turn) return;
    for (const event of historyEvents(this.sessionId, message.params.turn)) {
      if (message.method === "turn/completed" || event.kind === "turn-started")
        this.emit(event);
    }
  }
  private handleItem(message: Notification): void {
    const { item, turnId } = message.params;
    if (!this.sessionId || !item || !turnId) return;
    const event = itemEvent(this.sessionId, turnId, item);
    if (!event) return;
    if (event.correlationId) this.submitted.add(event.correlationId);
    this.emit(event);
  }
  private emit(event: AdapterEvent): void {
    if (this.emitted.has(event.cursor)) return;
    this.emitted.add(event.cursor);
    this.queue.push(event);
  }
  private disconnected(): void {
    this.connected = false;
    this.ready = false;
    this.approvals.clear();
    this.refusals.clear();
    if (this.sessionId)
      this.queue.push({
        kind: "error",
        sessionId: this.sessionId,
        cursor: "connection/lost",
        text: "Protocol disconnected; reconcile before submitting",
      });
    for (const waiter of this.approvalWaiters.values())
      waiter.reject(
        new Error(
          "Disconnected before approval acknowledgement; reconcile before retry",
        ),
      );
    this.approvalWaiters.clear();
  }
}
