import { randomUUID } from "node:crypto";
import type {
  PermissionResult,
  SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  UnsupportedCapabilityError,
  type AdapterCapability,
  type AdapterEvent,
  type AdapterFailureDiagnostics,
  type AdapterInput,
  type ApprovalDecision,
  type HarnessAdapter,
} from "../contract.js";
import { EventQueue } from "../event-queue.js";
import { processErrorDetails } from "./process.js";
import {
  claudeCleanupFailure,
  claudeResultWorkerFailure,
  claudeTurnCompletion,
  claudeWorkerFailure,
  ignoreClaudeResult,
  parseClaudeResult,
  type ClaudeFailure,
  type ClaudeResult,
} from "./result.js";
import {
  answerClaudeQuestion,
  denyClaudeTool,
  loadClaudeSdk,
  parseClaudeQuestions,
  setupTimeoutMs,
  startClaudeWorker,
  within,
  type ClaudeWorker,
} from "./sdk.js";
import type { ClaudeCodeOptions, Turn, TurnEvent } from "./types.js";

export { ClaudeProcessCleanupError, type ClaudeOwner } from "./process.js";
export { loadClaudeSdk } from "./sdk.js";
export type { ClaudeCodeOptions } from "./types.js";

const processFailed = { errorCode: "processFailed" } as const;
const interruptTimeoutMs = 2_000;

export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly capabilities: ReadonlySet<AdapterCapability>;
  private readonly events = new EventQueue<AdapterEvent>();
  private readonly sessionId: string;
  private readonly options: ClaudeCodeOptions;
  private worker: ClaudeWorker | undefined;
  private retiring: ClaudeWorker | undefined;
  private closed = false;
  private closing: Promise<void> | undefined;
  private active: Turn | undefined;
  private lastResult = { id: "", sequence: -1 };

  constructor(options: ClaudeCodeOptions) {
    this.options = options;
    this.sessionId = options.sessionId ?? randomUUID();
    const capabilities = new Set<AdapterCapability>([
      "submit",
      "observe",
      "interrupt",
      "reconcile",
      "newSession",
    ]);
    if (options.policy.permissionMode !== "dontAsk")
      capabilities.add("approve");
    this.capabilities = capabilities;
  }

  newSession() {
    return Promise.resolve({ id: this.sessionId });
  }
  reconcile(): Promise<AdapterEvent[]> {
    return Promise.resolve([]);
  }
  pendingState(): Promise<"none" | "some"> {
    return Promise.resolve(this.active ? "some" : "none");
  }
  observe(): AsyncIterable<AdapterEvent> {
    return this.events;
  }
  submit(input: AdapterInput): Promise<{ turnId: string }> {
    if (this.closed || this.active)
      return Promise.reject(new Error("Claude Code is not idle"));
    const done: PromiseWithResolvers<void> = Promise.withResolvers();
    const turn: Turn = {
      id: randomUUID(),
      correlationId: input.correlationId,
      done: done.promise,
      settle: done.resolve,
      sent: false,
      progress: false,
      question: undefined,
    };
    this.active = turn;
    void this.dispatch(turn, input.text);
    return Promise.resolve({ turnId: turn.id });
  }

  private async dispatch(turn: Turn, text: string): Promise<void> {
    let worker: ClaudeWorker | undefined;
    let stage: AdapterFailureDiagnostics["stage"] = "cleanup";
    try {
      if (this.retiring) await this.retire(this.retiring);
      if (!this.running(turn)) return;
      stage = "launch";
      const warm = this.worker !== undefined;
      worker = this.worker ?? (await this.open(turn));
      if (!worker) return;
      stage = "initialize";
      await worker.ready(warm);
      if (!this.running(turn) || worker !== this.worker) return;
      stage = "handoff";
      if (!this.options.wasHandedOff(this.sessionId))
        this.options.onHandoff(this.sessionId);
      turn.sent = true;
      worker.send(turn.id, text);
    } catch (error) {
      const failure = claudeWorkerFailure(error, stage);
      if (worker) await this.failWorker(worker, failure);
      else this.finish(turn, failure);
    }
  }
  private running(turn: Turn): boolean {
    return this.active === turn && !turn.stopping && !this.closed;
  }

  private async open(turn: Turn): Promise<ClaudeWorker | undefined> {
    const sdk = await loadClaudeSdk();
    const executable =
      (await this.options.beforeSpawn()) ?? this.options.executable;
    const saved = await within(
      sdk.getSessionInfo(this.sessionId, { dir: this.options.cwd }),
      setupTimeoutMs,
    );
    if (!this.running(turn)) return;
    if (!saved && this.options.wasHandedOff(this.sessionId)) {
      this.finish(turn, { errorCode: "sessionNotFound" });
      return;
    }
    const worker: ClaudeWorker = startClaudeWorker(sdk, {
      ...this.options,
      executable,
      session: saved
        ? { resume: this.sessionId }
        : { sessionId: this.sessionId },
      canUseTool: (tool, input, { signal }) =>
        this.ask(worker, tool, input, signal),
    });
    this.worker = worker;
    this.lastResult = { id: "", sequence: -1 };
    void this.drain(worker);
    return worker;
  }
  private async drain(worker: ClaudeWorker): Promise<void> {
    let stream: AdapterFailureDiagnostics["stream"] = "eof";
    try {
      for await (const message of worker.query) {
        if (this.worker !== worker) return;
        await this.receive(worker, message);
      }
    } catch {
      stream = "error";
    }
    await this.failWorker(worker, {
      ...processFailed,
      diagnostics: {
        stage: this.active?.sent ? "stream" : "initialize",
        stream,
      },
    });
  }

  private receive(
    worker: ClaudeWorker,
    message: SDKMessage,
  ): void | Promise<void> {
    const turn = this.active;
    if (!turn) return;
    if (message.type === "result")
      return this.receiveResult(worker, turn, message);
    if (turn.sent && !turn.progress && message.session_id === this.sessionId) {
      turn.progress = true;
      this.emit(turn, "progress", {
        kind: "progress",
        progress: { kind: "thinking" },
      });
    }
  }
  private receiveResult(
    worker: ClaudeWorker,
    turn: Turn,
    message: SDKMessage,
  ): void | Promise<void> {
    const frame = parseClaudeResult(message);
    if (!frame.valid) return this.failWorker(worker, frame.failure);
    // A crashed CLI can synthesize a zeroed result. The stream exit owns it.
    if (!turn.sent && frame.orphaned)
      turn.startupDiagnostic = frame.diagnostics;
    if (ignoreClaudeResult(frame, this.sessionId, turn.id, this.lastResult))
      return;
    const failure = claudeResultWorkerFailure(frame, this.sessionId, turn);
    if (failure) return this.failWorker(worker, failure);
    this.lastResult = {
      id: turn.id,
      sequence: frame.sequence ?? this.lastResult.sequence,
    };
    this.finish(turn, frame.result);
  }

  private async retire(worker: ClaudeWorker): Promise<void> {
    if (this.worker === worker) {
      this.worker = undefined;
      this.retiring = worker;
    }
    await worker.close();
    if (this.retiring === worker) this.retiring = undefined;
  }
  private async failWorker(
    worker: ClaudeWorker,
    result: ClaudeFailure,
  ): Promise<void> {
    if (this.worker !== worker) return;
    const turn = this.active;
    if (turn) {
      turn.retiring = true;
      this.resolveQuestion(turn, denyClaudeTool("Claude Code stopped", true));
    }
    const diagnostics = {
      stage: "stream" as const,
      ...turn?.startupDiagnostic,
      ...worker.diagnostics(),
      ...result.diagnostics,
    };
    const final = await this.retire(worker).then(
      () => ({ ...result, diagnostics }),
      () => claudeCleanupFailure(diagnostics),
    );
    if (turn) this.finish(turn, final);
  }
  private finish(turn: Turn, result: ClaudeResult): void {
    if (this.active !== turn) return;
    this.resolveQuestion(turn, denyClaudeTool("The turn ended", true));
    this.active = undefined;
    turn.settle();
    if (this.closed) return;
    this.emit(turn, "end", claudeTurnCompletion(turn, result));
  }
  private emit(turn: Turn, suffix: string, event: TurnEvent): void {
    this.events.push({
      ...event,
      sessionId: this.sessionId,
      cursor: `${turn.id}/${suffix}`,
      turnId: turn.id,
      correlationId: turn.correlationId,
    });
  }

  interrupt(id: string): Promise<void> {
    const turn = this.active;
    if (
      !turn &&
      id === this.lastResult.id &&
      this.options.policy.permissionMode === "bypassPermissions"
    )
      return this.prepareSessionRotation();
    if (turn?.id !== id) return Promise.resolve();
    turn.stopping ??= Promise.resolve().then(() => this.stop(turn));
    return turn.stopping;
  }
  private async stop(turn: Turn): Promise<void> {
    const worker = this.worker;
    if (!worker) {
      if (turn.retiring) return turn.done;
      this.finish(turn, processFailed);
      return;
    }
    const fullAccess =
      this.options.policy.permissionMode === "bypassPermissions";
    if (fullAccess || !turn.sent)
      return this.failWorker(worker, {
        ...processFailed,
        diagnostics: { stage: "interrupt" },
      });
    try {
      const interrupt = worker.query.interrupt();
      this.resolveQuestion(
        turn,
        denyClaudeTool("The user stopped the turn", true),
      );
      await within(Promise.all([interrupt, turn.done]), interruptTimeoutMs);
    } catch (error) {
      if (this.active === turn)
        await this.failWorker(worker, {
          ...processFailed,
          diagnostics: { stage: "interrupt", ...processErrorDetails(error) },
        });
    }
  }

  private ask(
    worker: ClaudeWorker,
    tool: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<PermissionResult> {
    const turn = this.active;
    if (
      worker !== this.worker ||
      !turn?.sent ||
      !this.running(turn) ||
      signal.aborted
    )
      return Promise.resolve(
        denyClaudeTool("The turn is no longer active", true),
      );
    if (tool !== "AskUserQuestion" || !this.capabilities.has("approve"))
      return Promise.resolve(
        denyClaudeTool("This tool request is unsupported"),
      );
    const questions = parseClaudeQuestions(input);
    if (!questions || turn.question)
      return Promise.resolve(
        denyClaudeTool("Ask a single-choice question with distinct text"),
      );
    const id = randomUUID();
    const answer = Promise.withResolvers<PermissionResult>();
    const cancel = () => {
      this.cancelQuestion(turn, id);
    };
    turn.question = { id, input, questions, resolve: answer.resolve };
    signal.addEventListener("abort", cancel, { once: true });
    this.emit(turn, `ask/${id}`, {
      kind: "question-requested",
      requestId: id,
      questions,
    });
    return answer.promise.finally(() => {
      signal.removeEventListener("abort", cancel);
    });
  }
  private cancelQuestion(turn: Turn, id: string): void {
    if (turn.question?.id !== id) return;
    this.resolveQuestion(
      turn,
      denyClaudeTool("Claude Code cancelled the question", true),
    );
    this.emit(turn, `cancel/${id}`, {
      kind: "approval-resolved",
      requestId: id,
    });
  }

  private resolveQuestion(turn: Turn, result: PermissionResult): void {
    const question = turn.question;
    turn.question = undefined;
    question?.resolve(result);
  }

  approve(decision: ApprovalDecision): Promise<void> {
    return new Promise((resolve) => {
      const turn = this.active;
      const question = turn?.question;
      if (!turn || !this.running(turn) || question?.id !== decision.requestId)
        throw new Error("The Claude Code question is no longer active");
      const result = answerClaudeQuestion(
        question.input,
        question.questions,
        decision.decision,
      );
      this.resolveQuestion(turn, result);
      resolve();
    });
  }

  close(): Promise<void> {
    this.closed = true;
    this.events.close();
    if (this.active) this.finish(this.active, processFailed);
    return (this.closing ??= this.prepareSessionRotation().catch(
      (error: unknown) => {
        this.closing = undefined;
        throw error;
      },
    ));
  }

  async prepareSessionRotation(): Promise<void> {
    if (this.active) throw new Error("Claude Code is not idle");
    const worker = this.worker ?? this.retiring;
    if (worker) await this.retire(worker);
  }

  attach(): Promise<never> {
    return Promise.reject(new UnsupportedCapabilityError("attach"));
  }
}
