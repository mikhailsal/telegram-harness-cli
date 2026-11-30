import { randomUUID } from "node:crypto";
import {
  SteerRejectedError,
  UnsupportedCapabilityError,
  type AdapterCapability,
  type AdapterEvent,
  type AdapterInput,
  type AdapterSession,
  type ApprovalDecision,
  type HarnessAdapter,
  type HarnessModel,
  type HarnessSettings,
  type TurnOutcome,
} from "../contract.ts";
import { EventQueue } from "../event-queue.ts";
import { acpOutcome, acpUpdate } from "./events.ts";
import {
  cancelledRequestResult,
  parseAcpRequest,
  requestResult,
  type AcpRequest,
} from "./requests.ts";
import { openAcpSession } from "./session.ts";
import { AcpSettings } from "./settings.ts";
import {
  AcpTransport,
  type AcpIncoming,
  type AcpProcessOptions,
  type AcpRequestId,
} from "./transport.ts";

export interface AcpAdapterOptions extends Omit<AcpProcessOptions, "args"> {
  sessionId?: string;
  args?: readonly string[];
  botTokenEnv?: string;
}

interface ActiveTurn {
  id: string;
  correlationId: string;
  chunks: string[];
  generation: number;
  cursor: number;
  cancelling: boolean;
}

interface PendingRequest {
  id: AcpRequestId;
  request: AcpRequest;
}

export class AcpAdapter implements HarnessAdapter {
  readonly capabilities: ReadonlySet<AdapterCapability> = new Set([
    "submit",
    "observe",
    "interrupt",
    "approve",
    "reconcile",
    "newSession",
    "steer",
    "configure",
  ]);
  private readonly queue = new EventQueue<AdapterEvent>();
  private readonly transport: AcpTransport;
  private readonly settings = new AcpSettings();
  private readonly requests = new Map<string, PendingRequest>();
  private readonly submitted = new Set<string>();
  private readonly cwd: string;
  private sessionId: string | undefined;
  private opening: Promise<AdapterSession> | undefined;
  private closed = false;
  private ready = false;
  private dispatching = false;
  private turn: ActiveTurn | undefined;

  constructor(options: AcpAdapterOptions) {
    this.cwd = options.cwd;
    this.sessionId = options.sessionId;
    const env = Object.fromEntries(
      Object.entries(options.env).filter(
        ([key]) => key !== options.botTokenEnv,
      ),
    );
    this.transport = new AcpTransport(
      {
        executable: options.executable,
        args: ["acp", "--disable-telemetry", ...(options.args ?? [])],
        cwd: options.cwd,
        env,
        stderrPath: options.stderrPath,
      },
      (message) => {
        this.receive(message);
      },
      () => {
        this.disconnected();
      },
    );
  }

  private async open(): Promise<AdapterSession> {
    try {
      await this.transport.start();
      const session = await openAcpSession(
        this.transport,
        this.cwd,
        this.sessionId,
      );
      if (this.closed) throw new Error("ACP adapter is closed");
      this.sessionId = session.sessionId;
      this.settings.update(session.configOptions);
      this.ready = true;
      return { id: session.sessionId };
    } catch (error) {
      await this.transport.close();
      throw error;
    }
  }

  newSession(): Promise<AdapterSession> {
    if (this.closed) return Promise.reject(new Error("ACP adapter is closed"));
    return (this.opening ??= this.open());
  }

  async reconcile(): Promise<AdapterEvent[]> {
    if (this.sessionId) await this.newSession();
    // ACP does not send stable history event IDs. Replay during session/load
    // rebuilds the agent's context without redelivering old Telegram messages.
    return [];
  }

  async submit(input: AdapterInput): Promise<{ turnId: string }> {
    const sessionId = this.activeSessionId();
    if (this.turn || this.dispatching) throw new Error("An ACP turn is active");
    this.ensureNewInput(input);
    this.dispatching = true;
    try {
      await this.settings.configure(input.settings, (configId, value) =>
        this.transport.call("session/set_config_option", {
          sessionId,
          configId,
          value,
        }),
      );
      this.activeSessionId();
      const turn = {
        id: randomUUID(),
        correlationId: input.correlationId,
        chunks: [],
        generation: 0,
        cursor: 0,
        cancelling: false,
      };
      this.turn = turn;
      this.emit(turn, { kind: "turn-started" });
      this.prompt(turn, input);
      return { turnId: turn.id };
    } finally {
      this.dispatching = false;
    }
  }

  steer(input: AdapterInput, turnId: string): Promise<void> {
    return Promise.resolve().then(() => {
      const turn = this.turn;
      if (turn?.id !== turnId || turn.cancelling)
        throw new SteerRejectedError();
      this.ensureNewInput(input);
      this.prompt(turn, input);
    });
  }

  private ensureNewInput(input: AdapterInput): void {
    if (this.submitted.has(input.correlationId))
      throw new Error("Correlation ID already submitted");
  }

  private prompt(turn: ActiveTurn, input: AdapterInput): void {
    const sessionId = this.activeSessionId();
    this.submitted.add(input.correlationId);
    this.emit(turn, {
      kind: "input",
      text: input.text,
      correlationId: input.correlationId,
    });
    const generation = ++turn.generation;
    void this.transport
      .call(
        "session/prompt",
        { sessionId, prompt: [{ type: "text", text: input.text }] },
        null,
      )
      .then(
        (result) => {
          this.finish(turn, generation, acpOutcome(result));
        },
        () => {
          this.finish(turn, generation, "failed");
        },
      );
  }

  private finish(turn: ActiveTurn, generation: number, outcome: TurnOutcome) {
    // ACP finishes the previous prompt early when steer sends a new prompt.
    if (this.turn !== turn || turn.generation !== generation) return;
    this.resolveRequests(turn);
    if (turn.chunks.length)
      this.emit(turn, { kind: "output", text: turn.chunks.join("") });
    this.emit(turn, { kind: "turn-completed", outcome });
    this.turn = undefined;
  }

  async interrupt(turnId: string): Promise<void> {
    const turn = this.turn;
    if (turn?.id !== turnId || turn.cancelling) return;
    turn.cancelling = true;
    try {
      await this.transport.notify("session/cancel", {
        sessionId: this.activeSessionId(),
      });
      // agy closes its pending requests itself when it handles session/cancel.
      if (this.turn === turn) this.resolveRequests(turn);
    } catch (error) {
      turn.cancelling = false;
      throw error;
    }
  }

  async approve(decision: ApprovalDecision): Promise<void> {
    const turn = this.turn;
    const pending = this.requests.get(decision.requestId);
    if (!turn || turn.cancelling || !pending)
      throw new Error("ACP request is no longer pending");
    const result = requestResult(pending.request, decision.decision);
    this.requests.delete(decision.requestId);
    try {
      await this.transport.respond(pending.id, result);
    } catch (error) {
      if (this.turn === turn) this.requests.set(decision.requestId, pending);
      throw error;
    }
    this.emit(turn, {
      kind: "approval-resolved",
      requestId: decision.requestId,
    });
  }

  observe(): AsyncIterable<AdapterEvent> {
    return this.queue;
  }

  pendingState(): Promise<"none" | "some" | "unknown"> {
    if (!this.ready) return Promise.resolve("unknown");
    const busy =
      this.turn !== undefined || this.dispatching || this.requests.size > 0;
    return Promise.resolve(busy ? "some" : "none");
  }

  listModels(signal: AbortSignal): Promise<HarnessModel[]> {
    return Promise.resolve().then(() => {
      signal.throwIfAborted();
      return this.settings.models();
    });
  }

  currentSettings(signal: AbortSignal): Promise<HarnessSettings | undefined> {
    return Promise.resolve().then(() => {
      signal.throwIfAborted();
      return this.settings.current();
    });
  }

  attach(): Promise<never> {
    return Promise.reject(new UnsupportedCapabilityError("attach"));
  }

  async close(): Promise<void> {
    this.closed = true;
    this.ready = false;
    this.turn = undefined;
    this.requests.clear();
    this.queue.close();
    await this.transport.close();
  }

  private activeSessionId(): string {
    if (!this.ready || !this.sessionId)
      throw new Error("Open the ACP session before submitting");
    return this.sessionId;
  }

  private receive(message: AcpIncoming): void {
    if (message.id !== undefined) {
      void this.receiveRequest(message, message.id).catch(() => undefined);
      return;
    }
    if (message.method !== "session/update" || !this.sessionId) return;
    const update = acpUpdate(message.params, this.sessionId);
    if (update?.kind === "settings") this.settings.update(update.options);
    if (!this.ready || !this.turn) return;
    if (update?.kind === "chunk") this.turn.chunks.push(update.text);
    if (update?.kind === "progress")
      this.emit(this.turn, { kind: "progress", progress: update.progress });
  }

  private async receiveRequest(message: AcpIncoming, id: AcpRequestId) {
    const request = parseAcpRequest(message.method, message.params);
    if (!request)
      return this.transport.reject(id, -32602, "Unsupported ACP request");
    const turn = this.turn;
    if (!turn || turn.cancelling || request.sessionId !== this.sessionId)
      return this.transport.respond(id, cancelledRequestResult(request));
    const requestId = `${turn.id}/${typeof id}/${String(id)}`;
    if (this.requests.has(requestId)) return;
    this.requests.set(requestId, { id, request });
    this.emit(
      turn,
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

  private resolveRequests(turn: ActiveTurn): void {
    for (const requestId of this.requests.keys())
      this.emit(turn, { kind: "approval-resolved", requestId });
    this.requests.clear();
  }

  private emit(
    turn: ActiveTurn,
    event: Omit<AdapterEvent, "sessionId" | "cursor" | "turnId">,
  ): void {
    if (!this.sessionId) return;
    this.queue.push({
      correlationId: turn.correlationId,
      ...event,
      sessionId: this.sessionId,
      cursor: `${turn.id}/${String(++turn.cursor)}`,
      turnId: turn.id,
    });
  }

  private disconnected(): void {
    this.closed = true;
    this.ready = false;
    this.turn = undefined;
    this.requests.clear();
    if (this.sessionId)
      this.queue.push({
        kind: "error",
        sessionId: this.sessionId,
        cursor: `disconnect/${randomUUID()}`,
      });
    this.queue.close();
  }
}
