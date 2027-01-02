export type AdapterCapability =
  | "submit"
  | "observe"
  | "interrupt"
  | "approve"
  | "reconcile"
  | "newSession"
  | "attach"
  | "steer"
  | "compact"
  | "configure";
export interface HarnessSettings {
  model?: string;
  effort?: string;
  // A service tier id; null puts the thread back on the standard tier.
  serviceTier?: string | null;
}
export interface HarnessServiceTier {
  id: string;
  name: string;
  description: string;
}
export interface HarnessModel {
  id: string;
  model: string;
  displayName: string;
  description: string;
  hidden: boolean;
  isDefault: boolean;
  defaultReasoningEffort: string;
  supportedReasoningEfforts: { reasoningEffort: string; description: string }[];
  serviceTiers: HarnessServiceTier[];
}
export interface UsageWindow {
  usedPercent: number;
  durationMinutes?: number | undefined;
  label?: string | undefined;
  /** Unix timestamp in milliseconds. */
  resetsAt?: number | undefined;
}
export interface UsageGroup {
  label?: string | undefined;
  windows: UsageWindow[];
}
export interface AdapterInput {
  correlationId: string;
  text: string;
  settings?: HarnessSettings;
}
export interface AdapterSession {
  id: string;
  cursor?: string;
}
export type ProgressKind =
  "thinking" | "command" | "read" | "file-change" | "compacting";
export interface AdapterProgress {
  kind: ProgressKind;
  detail?: string;
}
export type TurnOutcome = "completed" | "failed" | "interrupted";
/** A blocking question the harness waits on; answered through approve(). */
export interface AdapterQuestion {
  id: string;
  question: string;
  isSecret: boolean;
  options?: { label: string; description: string }[] | null | undefined;
}
/** A question the agent sends alongside its output and does not wait on.
 * The core validates `questions` before it offers buttons. */
export interface AsyncQuestion {
  itemId: string | null;
  questions: unknown;
}

export interface AdapterFailureDiagnostics {
  stage:
    | "launch"
    | "initialize"
    | "handoff"
    | "stream"
    | "result"
    | "interrupt"
    | "cleanup";
  precedingStage?: AdapterFailureDiagnostics["stage"];
  timeoutMs?: number;
  errno?: string;
  stream?: "eof" | "error";
  exitCode?: number;
  signal?: NodeJS.Signals;
  stderrBytes?: number;
  sdkSubtype?: string | undefined;
  startupReason?: string | undefined;
  apiStatus?: number | undefined;
  invalidResultReason?:
    | "schema"
    | "beforeHandoff"
    | "sessionMismatch"
    | "inputMismatch"
    | "emptyOutput";
}

export interface AdapterEvent {
  kind:
    | "input"
    | "output"
    | "turn-started"
    | "turn-completed"
    | "progress"
    | "approval-requested"
    | "question-requested"
    | "approval-resolved"
    | "request-refused"
    | "steer-rejected"
    | "submit-auth-required"
    | "turn-error"
    | "error";
  sessionId: string;
  cursor: string;
  turnId?: string;
  correlationId?: string;
  /** request-refused: the method of the request, safe to log. */
  text?: string;
  requestId?: string;
  /** progress: what the agent is doing now. */
  progress?: AdapterProgress;
  /** turn-completed: how the turn ended; absent means completed. */
  outcome?: TurnOutcome;
  /** turn-completed: why the turn failed, in the agent's own words. It is
   * shown to the owner and never logged. */
  failure?: string;
  /** turn-started: the earlier turn this one continues. */
  rootTurnId?: string;
  /** The reason an agent rejected a turn or became unavailable. */
  errorCode?:
    | "modelNotFound"
    | "authenticationRequired"
    | "sessionNotFound"
    | "sessionBusy"
    | "versionMismatch"
    | "processCleanupFailed"
    | "invalidResult"
    | "processFailed"
    | "other";
  /** Structured diagnostics safe to log. Raw provider output is excluded. */
  diagnostics?: AdapterFailureDiagnostics;
  /** question-requested: the questions, in order. */
  questions?: AdapterQuestion[];
  /** approval-requested: the command or reason shown on the card. */
  approvalDetail?: string;
  /** output: set when this output is a question sent alongside the work. */
  asyncQuestion?: AsyncQuestion;
}
export interface AdapterAttachment {
  command: string;
  args: string[];
  env?: Record<string, string>;
}
export type ApprovalAnswer =
  | { kind: "approval"; approved: boolean }
  | { kind: "answers"; answers: Record<string, { answers: string[] }> };
export interface ApprovalDecision {
  requestId: string;
  decision: ApprovalAnswer;
}
/** approve() throws this when the answer certainly did not reach the harness. */
export class AnswerNotSentError extends Error {}
/** submit() and steer() throw this when the input certainly did not leave. */
export class InputNotSentError extends Error {
  constructor() {
    super("The input was not sent. Reconcile the active session first");
    this.name = "InputNotSentError";
  }
}
/** The saved session and its unfinished turns are over; a new one replaces it. */
export class SessionEndedError extends Error {
  /** What the session did that the bridge has not seen. */
  readonly unseen: AdapterEvent[];
  constructor(message: string, unseen: AdapterEvent[] = []) {
    super(message);
    this.name = "SessionEndedError";
    this.unseen = unseen;
  }
}
/** interrupt() ended the turn, but a command it started may still run. */
export class CommandsNotStoppedError extends Error {
  constructor(cause: unknown) {
    super("The task has stopped, but its command may still be running", {
      cause,
    });
    this.name = "CommandsNotStoppedError";
  }
}
export interface LiveRequest {
  /** Absent when the harness did not name the turn. */
  turnId?: string;
  /** The card text; "" if the request has none. */
  detail: string;
}
export interface HarnessAdapter {
  readonly capabilities: ReadonlySet<AdapterCapability>;
  newSession(): Promise<AdapterSession>;
  submit(input: AdapterInput): Promise<{ turnId?: string }>;
  observe(): AsyncIterable<AdapterEvent>;
  interrupt(turnId: string): Promise<void>;
  approve(decision: ApprovalDecision): Promise<void>;
  /** The request this ID stands for now, if the harness waits on one. */
  liveRequest?(requestId: string): LiveRequest | undefined;
  /** The bridge calls this before reconcile() on a saved session. It restarts
   * an agent process that has ended and returns true if it did: the turns that
   * process was running are lost. Throws SessionEndedError if the session
   * cannot continue. */
  reopen?(): Promise<boolean>;
  reconcile(cursor?: string): Promise<AdapterEvent[]>;
  attach(): Promise<AdapterAttachment>;
  /** Release idle resources before replacing the session. */
  prepareSessionRotation?(): Promise<void>;
  close(): Promise<void>;
  /** A pending steer is confirmed by an input event or refused by a steer-rejected event. */
  steer?(
    input: AdapterInput,
    turnId: string,
  ): Promise<void> | Promise<"pending">;
  /** `settings` apply where the harness takes them per run. */
  compact?(settings?: HarnessSettings): Promise<void>;
  pendingState?(): Promise<"none" | "some" | "unknown">;
  /** `efforts`: only the efforts are needed, so a harness that cannot tell
   * which models it offers now may return the known ones as hidden. */
  listModels?(
    signal: AbortSignal,
    need?: "choice" | "efforts",
  ): Promise<HarnessModel[]>;
  currentSettings?(signal: AbortSignal): Promise<HarnessSettings | undefined>;
  readUsage?(signal: AbortSignal): Promise<UsageGroup[]>;
}
export class UnsupportedCapabilityError extends Error {
  readonly capability: AdapterCapability;
  constructor(capability: AdapterCapability) {
    super(`Adapter does not support ${capability}`);
    this.name = "UnsupportedCapabilityError";
    this.capability = capability;
  }
}
export class SteerRejectedError extends Error {
  constructor() {
    super("The active turn did not accept the follow-up");
    this.name = "SteerRejectedError";
  }
}
export class CompactRejectedError extends Error {
  constructor() {
    super("Compaction was rejected by the harness");
    this.name = "CompactRejectedError";
  }
}
/** compact() throws this when the context is too short to shrink. */
export class NothingToCompactError extends Error {
  constructor() {
    super("There is nothing to compact");
    this.name = "NothingToCompactError";
  }
}
export class SettingsUnsupportedError extends Error {
  constructor() {
    super("The harness cannot list models");
    this.name = "SettingsUnsupportedError";
  }
}
