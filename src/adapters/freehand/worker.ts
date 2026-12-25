import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  ClaudeProcessCleanupError,
  claudeWorkerExited,
  claudeWorkerMarker,
  currentBoot,
  recordChild,
  stopClaudeWorker,
  within,
  type ClaudeOwner,
} from "../claudecode/process.js";
import { scopedClaudeCommand } from "../claudecode/scope.js";
import {
  LineSplitter,
  parseFreehandEvent,
  type FreehandEvent,
} from "./events.js";

const interruptTimeoutMs = 5_000;
const drainTimeoutMs = 1_000;
const stderrLimit = 8_192;

export type FreehandOwner = ClaudeOwner;

export class FreehandCleanupError extends ClaudeProcessCleanupError {
  constructor(pid: number, cause?: unknown) {
    super(pid, { cause, group: true });
    this.name = "FreehandCleanupError";
    this.message = `A previous Freehand process group ${String(pid)} is still running or its exit could not be verified. Check the remaining processes and run thc doctor`;
  }
}

export async function stopFreehandWorker(owner: FreehandOwner): Promise<void> {
  try {
    await stopClaudeWorker(owner);
  } catch (error) {
    throw new FreehandCleanupError(owner.pid, error);
  }
}

export async function assertFreehandExited(
  owner: FreehandOwner,
): Promise<void> {
  const exited = await claudeWorkerExited(owner).catch((error: unknown) => {
    throw new FreehandCleanupError(owner.pid, error);
  });
  if (!exited) throw new FreehandCleanupError(owner.pid);
}

export interface FreehandLaunch {
  executable: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  prompt: string;
  /** Run in a systemd scope, which also holds commands that left the group. */
  scoped: boolean;
  onSpawn(owner: FreehandOwner): void;
  onEvent(event: FreehandEvent): void;
}
export interface FreehandExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** The end of stderr. It can quote the conversation: never log it. */
  stderr: string;
  stderrBytes: number;
}

/** One `freehand -p` process, which runs one turn. */
export class FreehandRun {
  /** Rejects when the process did not start or could not be stopped. */
  readonly ended: Promise<FreehandExit>;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly end = Promise.withResolvers<FreehandExit>();
  private readonly owner: FreehandOwner | undefined;
  private stderr = "";
  private stderrBytes = 0;
  private failed = false;

  constructor(launch: FreehandLaunch) {
    this.ended = this.end.promise;
    // stop() and the turn may both be waiting, or neither yet.
    this.ended.catch(() => undefined);
    const marker = `freehand-${randomUUID()}`;
    const { command, args } = launch.scoped
      ? scopedClaudeCommand(marker, launch.executable, launch.args)
      : { command: launch.executable, args: launch.args };
    this.child = spawn(command, args, {
      cwd: launch.cwd,
      env: { ...launch.env, [claudeWorkerMarker]: marker },
      detached: true,
      stdio: "pipe",
    });
    this.child.once("error", this.end.reject);
    this.child.stdin.on("error", () => undefined);
    this.owner = this.identify(launch, marker);
    this.read(launch);
    this.child.stdin.end(launch.prompt);
  }

  private identify(
    launch: FreehandLaunch,
    marker: string,
  ): FreehandOwner | undefined {
    const { pid } = this.child;
    if (pid === undefined) return;
    try {
      return recordChild(
        pid,
        currentBoot(),
        (owner) => {
          launch.onSpawn(owner);
        },
        marker,
        launch.scoped,
      );
    } catch (error) {
      // It has no prompt yet, so it has started nothing of its own.
      this.child.kill("SIGKILL");
      throw error;
    }
  }

  private read(launch: FreehandLaunch): void {
    const { child } = this;
    const lines = new LineSplitter((line) => {
      const event = this.failed ? undefined : parseFreehandEvent(line);
      if (!event) return;
      try {
        launch.onEvent(event);
      } catch (error) {
        this.failed = true;
        this.end.reject(error);
      }
    });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      lines.push(chunk);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      this.stderrBytes += Buffer.byteLength(chunk);
      this.stderr = (this.stderr + chunk).slice(-stderrLimit);
    });
    child.once("exit", (code, signal) => {
      const finish = () => {
        clearTimeout(timer);
        lines.end();
        child.stdout.destroy();
        child.stderr.destroy();
        const { stderr, stderrBytes } = this;
        this.end.resolve({ code, signal, stderr, stderrBytes });
      };
      // A background command may still hold the pipes open.
      const timer = setTimeout(finish, drainTimeoutMs);
      child.once("close", finish);
    });
  }

  /** Only SIGINT lets Freehand end its running command and save the turn. */
  async stop(): Promise<void> {
    if (!this.owner) return;
    this.child.kill("SIGINT");
    try {
      await within(this.ended, interruptTimeoutMs);
    } catch {
      await this.cleanUp().catch(this.end.reject);
    }
  }

  /** Ends Freehand and whatever it left behind. */
  async cleanUp(): Promise<void> {
    if (this.owner) await stopFreehandWorker(this.owner);
  }
}
