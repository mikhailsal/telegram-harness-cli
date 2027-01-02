import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import {
  CompactRejectedError,
  InputNotSentError,
  NothingToCompactError,
  UnsupportedCapabilityError,
  type AdapterCapability,
  type AdapterEvent,
  type AdapterInput,
  type HarnessAdapter,
  type HarnessModel,
  type HarnessSettings,
} from "../contract.js";
import { EventQueue } from "../event-queue.js";
import {
  canCompact,
  forceCompaction,
  type ForcedCompaction,
} from "./compaction.js";
import { supportedEventSchema, type FreehandEvent } from "./events.js";
import { readFreehandSettings } from "./files.js";
import {
  compactionOutcome,
  interrupted,
  launchFailure,
  succeeded,
  turnOutcome,
  type FreehandOutcome,
  type FreehandReport,
} from "./outcome.js";
import {
  FreehandRun,
  type FreehandExit,
  type FreehandOwner,
} from "./worker.js";

/** The session as Freehand knows it: its ID appears only after the first run. */
export interface FreehandSession {
  id: string;
  path: string;
}
export interface FreehandOptions {
  executable: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  home: string;
  scoped: boolean;
  /** The bridge's own ID of this conversation. */
  sessionId: string;
  session(): FreehandSession | undefined;
  onSession(session: FreehandSession): void;
  /** Rejects while an earlier process may still be running. */
  beforeSpawn(): Promise<void>;
  onSpawn(owner: FreehandOwner): void;
  /** The process and all it left behind that has to stop are gone. */
  onExit(): void;
  onForcedCompaction(saved: ForcedCompaction): void;
  restoreCompaction(): Promise<void>;
  listModels(
    signal: AbortSignal,
    need?: "choice" | "efforts",
  ): Promise<HarnessModel[]>;
}

interface Turn {
  id: string;
  correlationId?: string;
  compact: boolean;
  done: PromiseWithResolvers<undefined>;
  report: FreehandReport;
  lastProgress: number;
  run?: FreehandRun;
  stopping?: Promise<unknown>;
  restoring?: Promise<void>;
}
function stopRequested(turn: Turn): boolean {
  return turn.stopping !== undefined;
}

/** Only a task that succeeded may leave a command such as a dev server
 * running. After a stop, an error, or a crash nothing may stay. */
async function settled(turn: Turn, run: FreehandRun): Promise<FreehandExit> {
  let exit: FreehandExit | undefined;
  try {
    exit = await run.ended;
    return exit;
  } finally {
    const { result } = turn.report;
    const finished = exit && !exit.signal && result && succeeded(result);
    if (!finished || stopRequested(turn)) await run.cleanUp();
  }
}

const compactPrompt =
  "The context was compacted on request. Reply with OK only.";
const progressIntervalMs = 10_000;

/** Runs every turn as one `freehand -p` process that resumes the session. */
export class FreehandAdapter implements HarnessAdapter {
  readonly capabilities: ReadonlySet<AdapterCapability> = new Set([
    "submit",
    "observe",
    "interrupt",
    "reconcile",
    "newSession",
    "compact",
    "configure",
  ]);
  private readonly events = new EventQueue<AdapterEvent>();
  private readonly options: FreehandOptions;
  private active: Turn | undefined;
  private closed = false;
  // --model and --effort apply to one run, so the session file lags behind.
  private applied: HarnessSettings = {};

  constructor(options: FreehandOptions) {
    this.options = options;
  }

  newSession() {
    return Promise.resolve({ id: this.options.sessionId });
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
  approve(): Promise<never> {
    return Promise.reject(new UnsupportedCapabilityError("approve"));
  }
  attach(): Promise<never> {
    return Promise.reject(new UnsupportedCapabilityError("attach"));
  }

  submit(input: AdapterInput): Promise<{ turnId: string }> {
    if (this.closed || this.active)
      return Promise.reject(new InputNotSentError());
    const turn = this.begin(false, input.correlationId);
    void this.perform(turn, input.text, input.settings);
    return Promise.resolve({ turnId: turn.id });
  }

  async compact(settings?: HarnessSettings): Promise<void> {
    const session = this.options.session();
    if (!session || !(await canCompact(session.path)))
      throw new NothingToCompactError();
    if (this.closed || this.active) throw new CompactRejectedError();
    const turn = this.begin(true);
    this.emit(turn, "start", { kind: "turn-started" });
    this.emit(turn, "compacting", {
      kind: "progress",
      progress: { kind: "compacting" },
    });
    void this.perform(turn, compactPrompt, settings);
  }

  private begin(compact: boolean, correlationId?: string): Turn {
    const turn: Turn = {
      id: randomUUID(),
      ...(correlationId ? { correlationId } : {}),
      compact,
      done: Promise.withResolvers<undefined>(),
      report: {},
      lastProgress: 0,
    };
    this.active = turn;
    return turn;
  }

  private async perform(
    turn: Turn,
    prompt: string,
    settings: HarnessSettings | undefined,
  ): Promise<void> {
    const outcome = await this.execute(turn, prompt, settings).catch(
      launchFailure,
    );
    this.active = undefined;
    if (!this.closed)
      this.emit(turn, "end", { kind: "turn-completed", ...outcome });
    turn.done.resolve(undefined);
  }

  private async execute(
    turn: Turn,
    prompt: string,
    settings: HarnessSettings | undefined,
  ): Promise<FreehandOutcome> {
    const { options } = this;
    await options.beforeSpawn();
    const session = options.session();
    try {
      if (turn.compact && session)
        await forceCompaction(session.path, (saved) => {
          options.onForcedCompaction(saved);
        });
      if (stopRequested(turn)) return interrupted;
      const run = new FreehandRun({
        ...options,
        args: launchArguments(session, settings),
        prompt,
        onEvent: (event) => {
          this.receive(turn, event);
        },
      });
      turn.run = run;
      this.applied = settings ?? {};
      const exit = await settled(turn, run);
      options.onExit();
      if (stopRequested(turn) && !turn.report.unsupported) return interrupted;
      return (turn.compact ? compactionOutcome : turnOutcome)(
        turn.report,
        exit,
      );
    } finally {
      if (turn.compact) {
        await turn.restoring;
        await options.restoreCompaction();
      }
    }
  }

  private receive(turn: Turn, event: FreehandEvent): void {
    const { report } = turn;
    if (turn.compact && event.type !== "session") this.restoreEarly(turn);
    switch (event.type) {
      case "session":
        if (event.schema === supportedEventSchema) {
          this.options.onSession({
            id: event.id,
            path: resolve(this.options.cwd, event.path),
          });
          report.session = true;
        } else {
          report.unsupported = true;
          void this.interrupt(turn.id);
        }
        break;
      case "result":
        report.result = event;
        break;
      case "compaction":
        report.compacted = true;
        break;
      case "compaction_failed":
        report.compactionError = event.error || "Freehand gave no reason.";
        break;
      default:
        if (!turn.compact) this.progress(turn, event);
    }
  }

  /** Freehand reads its settings once, after the session event. Any later event
   * means that the forced value has done its work, and a terminal that opens the
   * conversation from now on must not read it. */
  private restoreEarly(turn: Turn): void {
    // A failure is reported by the second attempt, after the run.
    turn.restoring ??= this.options.restoreCompaction().catch(() => undefined);
  }

  private progress(
    turn: Turn,
    event: Exclude<
      FreehandEvent,
      { type: "session" | "result" | "compaction" | "compaction_failed" }
    >,
  ): void {
    const now = performance.now();
    // Text and reasoning arrive token by token; they only show it is alive.
    if (
      (event.type === "text" || event.type === "reasoning") &&
      now - turn.lastProgress < progressIntervalMs
    )
      return;
    turn.lastProgress = now;
    const command = event.type === "tool_start" && event.args?.command;
    this.emit(turn, "progress", {
      kind: "progress",
      progress: command
        ? { kind: "command", detail: command }
        : {
            kind: event.type === "compaction_start" ? "compacting" : "thinking",
          },
    });
  }

  private emit(
    turn: Turn,
    suffix: string,
    event: Omit<AdapterEvent, "sessionId" | "turnId" | "cursor">,
  ): void {
    this.events.push({
      ...event,
      sessionId: this.options.sessionId,
      cursor: `${turn.id}/${suffix}`,
      turnId: turn.id,
      ...(turn.correlationId ? { correlationId: turn.correlationId } : {}),
    });
  }

  async interrupt(id: string): Promise<void> {
    const turn = this.active;
    if (turn?.id !== id) return;
    turn.stopping ??= Promise.resolve()
      .then(() => turn.run?.stop())
      .then(() => turn.done.promise);
    await turn.stopping;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.events.close();
    if (this.active) await this.interrupt(this.active.id);
  }

  prepareSessionRotation(): Promise<void> {
    return this.active
      ? Promise.reject(new Error("Freehand is not idle"))
      : Promise.resolve();
  }

  listModels(
    signal: AbortSignal,
    need?: "choice" | "efforts",
  ): Promise<HarnessModel[]> {
    return this.options.listModels(signal, need);
  }
  async currentSettings(): Promise<HarnessSettings> {
    const folder = this.options.session()?.path ?? this.options.home;
    const saved = await readFreehandSettings(join(folder, "config.json"));
    return { ...saved, ...this.applied };
  }
}

function launchArguments(
  session: FreehandSession | undefined,
  settings: HarnessSettings | undefined,
): string[] {
  return [
    "-p",
    "-",
    "--json",
    ...(session ? ["--resume", session.id] : []),
    ...(settings?.model ? ["--model", settings.model] : []),
    ...(settings?.effort ? ["--effort", settings.effort] : []),
  ];
}
