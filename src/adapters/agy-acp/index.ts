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
import { authenticationNotice, isAuthenticationError } from "./auth.ts";
import { acpOutcome } from "./events.ts";
import { AcpPendingRequests } from "./pending.ts";
import { receiveAcpMessage } from "./receiver.ts";
import { acpPendingState } from "./state.ts";
import { acpProcessOptions, type AcpAdapterOptions } from "./options.ts";
import { openAcpSession, requireAcpSession } from "./session.ts";
import {
  AcpSettings,
  configureForSubmit,
  configureInitialMode,
  listedModels,
  listedSettings,
} from "./settings.ts";
import {
  ensureNewInput,
  newAcpTurn,
  promptFailure as settlePromptFailure,
  promptResult as settlePromptResult,
  type AcpActiveTurn,
  type PromptFailure,
  type RejectedAcpSteer,
} from "./turn-state.ts";
import { AcpTransport, type AcpIncoming } from "./transport.ts";

export type { AcpAdapterOptions } from "./options.ts";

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
  private readonly requests = new AcpPendingRequests();
  private readonly submitted = new Set<string>();
  private readonly cwd: string;
  private readonly allowTool: AcpAdapterOptions["allowTool"];
  private readonly mode: AcpAdapterOptions["mode"];
  private sessionId: string | undefined;
  private opening: Promise<AdapterSession> | undefined;
  private closed = false;
  private ready = false;
  private dispatching = false;
  private turn: AcpActiveTurn | undefined;
  constructor(options: AcpAdapterOptions) {
    this.cwd = options.cwd;
    this.allowTool = options.allowTool;
    this.mode = options.mode;
    this.sessionId = options.sessionId;
    this.transport = new AcpTransport(
      acpProcessOptions(options),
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
      await configureInitialMode(this.settings, this.mode, (configId, value) =>
        this.transport.call("session/set_config_option", {
          sessionId: session.sessionId,
          configId,
          value,
        }),
      );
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
    return [];
  }
  async submit(input: AdapterInput): Promise<{ turnId: string }> {
    const sessionId = this.activeSessionId();
    if (this.turn || this.dispatching) throw new Error("An ACP turn is active");
    ensureNewInput(this.submitted, input.correlationId);
    this.dispatching = true;
    try {
      if (
        !(await configureForSubmit(
          this.settings,
          input.settings,
          (configId, value) =>
            this.transport.call("session/set_config_option", {
              sessionId,
              configId,
              value,
            }),
        ))
      ) {
        const turn = newAcpTurn(input.correlationId);
        this.turn = turn;
        this.emit(turn, { kind: "turn-started" });
        this.emit(turn, { kind: "turn-error", errorCode: "modelNotFound" });
        this.finish(turn, "failed");
        return { turnId: turn.id };
      }
      this.activeSessionId();
      const turn = newAcpTurn(input.correlationId);
      this.turn = turn;
      this.emit(turn, { kind: "turn-started" });
      await this.prompt(turn, input, turn.generation, true);
      return { turnId: turn.id };
    } finally {
      this.dispatching = false;
    }
  }
  async steer(input: AdapterInput, turnId: string): Promise<"pending"> {
    const turn = this.turn;
    if (turn?.id !== turnId || turn.cancelling || turn.steering)
      throw new SteerRejectedError();
    ensureNewInput(this.submitted, input.correlationId);
    const generation = turn.generation + 1;
    turn.touched.delete(generation);
    turn.steering = { generation, input, priorOutcome: undefined };
    try {
      await this.prompt(turn, input, generation, false);
      return "pending";
    } catch (error) {
      if (turn.steering.generation === generation) turn.steering = undefined;
      throw error;
    }
  }
  private async prompt(
    turn: AcpActiveTurn,
    input: AdapterInput,
    generation: number,
    accepted: boolean,
  ): Promise<void> {
    const sessionId = this.activeSessionId();
    this.submitted.add(input.correlationId);
    if (accepted)
      this.emit(turn, {
        kind: "input",
        text: input.text,
        correlationId: input.correlationId,
      });
    const call = this.transport.dispatch(
      "session/prompt",
      { sessionId, prompt: [{ type: "text", text: input.text }] },
      null,
    );
    await call.written;
    void call.result.then(
      (result) => {
        this.promptResult(turn, generation, acpOutcome(result));
      },
      (error: unknown) => {
        this.promptFailure(turn, generation, error);
      },
    );
  }
  private promptResult(
    turn: AcpActiveTurn,
    generation: number,
    outcome: TurnOutcome,
  ): void {
    if (this.turn !== turn) return;
    const result = settlePromptResult(turn, generation, outcome);
    if (result.kind !== "finish") return;
    if (result.cancelBefore !== undefined)
      this.resolveRequests(turn, result.cancelBefore, true);
    if (result.acceptedInput)
      this.emit(turn, {
        kind: "input",
        text: result.acceptedInput.text,
        correlationId: result.acceptedInput.correlationId,
      });
    this.finish(turn, result.outcome);
  }
  private promptFailure(
    turn: AcpActiveTurn,
    generation: number,
    error: unknown,
  ): void {
    if (this.turn !== turn) return;
    const auth = isAuthenticationError(error);
    const result = settlePromptFailure(turn, generation, auth);
    if (!result) return;
    const touched = turn.touched.has(generation);
    if (auth) this.beginAuthenticationRecovery(turn, result, touched);
    if (result.kind === "steer-rejected")
      this.finishFailedSteer(turn, result, touched, auth);
    else if (!auth || touched) this.finish(turn, "failed");
    if (auth) {
      this.turn = undefined;
      this.authenticationEvent("error");
      void this.transport.close();
    }
  }
  private beginAuthenticationRecovery(
    turn: AcpActiveTurn,
    result: PromptFailure,
    touched: boolean,
  ): void {
    // Pause the engine before it handles any approval or completion events.
    this.authenticationEvent(
      "submit-auth-required",
      touched ? undefined : result.correlationId,
    );
    this.resolveRequests(turn, Infinity, true);
    if (result.kind === "failed" && turn.steering)
      this.interruptSteer(turn, turn.steering.input.correlationId);
  }
  private finishFailedSteer(
    turn: AcpActiveTurn,
    steer: RejectedAcpSteer,
    touched: boolean,
    auth: boolean,
  ): void {
    const { correlationId, priorOutcome } = steer;
    if (touched) this.interruptSteer(turn, correlationId);
    else {
      this.submitted.delete(correlationId);
      if (!auth) this.emit(turn, { kind: "steer-rejected", correlationId });
    }
    if (priorOutcome !== undefined) this.finish(turn, priorOutcome);
  }
  private interruptSteer(turn: AcpActiveTurn, correlationId: string): void {
    this.emit(turn, {
      kind: "turn-completed",
      correlationId,
      outcome: "interrupted",
    });
  }
  private finish(turn: AcpActiveTurn, outcome: TurnOutcome) {
    if (this.turn !== turn) return;
    this.resolveRequests(turn);
    if (turn.chunks.length)
      this.emit(turn, { kind: "output", text: turn.chunks.join("") });
    this.emit(turn, { kind: "turn-completed", outcome });
    this.turn = undefined;
  }
  private authenticationEvent(
    kind: "submit-auth-required" | "error",
    correlationId?: string,
  ): void {
    if (!this.sessionId) return;
    this.ready = false;
    this.queue.push(authenticationNotice(this.sessionId, kind, correlationId));
  }
  async interrupt(turnId: string): Promise<void> {
    const turn = this.turn;
    if (turn?.id !== turnId || turn.cancelling) return;
    turn.cancelling = true;
    try {
      await this.transport.notify("session/cancel", {
        sessionId: this.activeSessionId(),
      });
      if (this.turn === turn) this.resolveRequests(turn, Infinity, true);
    } catch (error) {
      turn.cancelling = false;
      throw error;
    }
  }
  async approve(decision: ApprovalDecision): Promise<void> {
    const turn = this.turn;
    await this.requests.approve(
      decision,
      turn,
      (id, result) => this.transport.respond(id, result),
      (event) => {
        if (turn) this.emit(turn, event);
      },
    );
  }
  observe(): AsyncIterable<AdapterEvent> {
    return this.queue;
  }
  pendingState(): Promise<"none" | "some" | "unknown"> {
    return Promise.resolve(
      acpPendingState(
        this.ready,
        this.turn !== undefined || this.dispatching || this.requests.size > 0,
      ),
    );
  }
  listModels(signal: AbortSignal): Promise<HarnessModel[]> {
    return Promise.resolve(listedModels(signal, this.settings));
  }
  currentSettings(signal: AbortSignal): Promise<HarnessSettings | undefined> {
    return Promise.resolve(listedSettings(signal, this.settings));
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
    return requireAcpSession(this.ready, this.sessionId);
  }
  private receive(message: AcpIncoming): void {
    receiveAcpMessage({
      message,
      sessionId: this.sessionId,
      ready: this.ready,
      turn: this.turn,
      requests: this.requests,
      allowTool: this.allowTool,
      transport: this.transport,
      settings: this.settings,
      emit: (active, event) => {
        this.emit(active, event);
      },
      isCurrent: (active, generation) =>
        this.turn === active &&
        !active.cancelling &&
        active.generation === generation,
    });
  }
  private resolveRequests(
    turn: AcpActiveTurn,
    generation = Infinity,
    answerCancelled = false,
  ): void {
    this.requests.resolve(
      generation,
      answerCancelled,
      (id, result) => this.transport.respond(id, result),
      (event) => {
        this.emit(turn, event);
      },
    );
  }
  private emit(
    turn: AcpActiveTurn,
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
