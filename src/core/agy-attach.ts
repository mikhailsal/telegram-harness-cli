import { randomUUID } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { withFileLock } from "./lock.js";
import { atomicJson, isMissing, readJson } from "./state.js";

export const agyAttachFile = "agy-attach.json";

const processSchema = z.strictObject({
  pid: z.number().int().positive(),
  start: z.string().min(1),
});
const handoffSchema = z.strictObject({
  id: z.uuid(),
  phase: z.enum(["requested", "parked", "running", "resume"]),
  now: z.boolean(),
  requester: processSchema,
  tui: processSchema.optional(),
});
export type AgyAttachState = z.infer<typeof handoffSchema>;
export type ProcessIdentity = z.infer<typeof processSchema>;
type AttachPhase = AgyAttachState["phase"];
const previousAttachPhase = { parked: "requested", running: "parked" } as const;

export function parseProcessIdentity(raw: string): ProcessIdentity {
  return processSchema.parse(JSON.parse(raw) as unknown);
}

function path(directory: string): string {
  return join(directory, ".thc", agyAttachFile);
}

function handoffLock(directory: string): string {
  return join(directory, ".thc", "agy-attach.lock");
}

export async function processIdentity(
  pid: number,
): Promise<ProcessIdentity | undefined> {
  try {
    const value = await readFile(`/proc/${String(pid)}/stat`, "utf8");
    const start = value.slice(value.lastIndexOf(")") + 2).split(" ")[19];
    return start ? { pid, start } : undefined;
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
}

export async function processIsAlive(
  identity: ProcessIdentity | undefined,
): Promise<boolean> {
  if (!identity) return false;
  return (await processIdentity(identity.pid))?.start === identity.start;
}

export async function readAgyAttach(
  directory: string,
): Promise<AgyAttachState | undefined> {
  return readJson(path(directory), handoffSchema.optional(), undefined);
}

export async function requestAgyAttach(
  directory: string,
  now: boolean,
): Promise<AgyAttachState> {
  const requester = await processIdentity(process.pid);
  if (!requester) throw new Error("Cannot identify attach process");
  return withFileLock(handoffLock(directory), async () => {
    const prior = await readAgyAttach(directory);
    if (
      prior &&
      ((await processIsAlive(prior.requester)) ||
        (await processIsAlive(prior.tui)))
    )
      throw new Error("Another agy attach handoff is already in progress");
    const state: AgyAttachState = {
      id: randomUUID(),
      phase: "requested",
      now,
      requester,
    };
    await atomicJson(path(directory), state);
    return state;
  });
}

export async function updateAgyAttach(
  directory: string,
  id: string,
  phase: Exclude<AttachPhase, "requested">,
  tui?: ProcessIdentity,
  expected?: AttachPhase,
): Promise<boolean> {
  return withFileLock(handoffLock(directory), async () => {
    const current = await readAgyAttach(directory);
    const from = phase === "resume" ? expected : previousAttachPhase[phase];
    if (current?.id !== id || (from && current.phase !== from)) return false;
    if (phase === "running" && !tui) return false;
    await atomicJson(path(directory), {
      ...current,
      phase,
      ...(tui && phase === "running" ? { tui } : {}),
    });
    return true;
  });
}

async function clearAgyAttach(
  directory: string,
  state: AgyAttachState,
): Promise<void> {
  await withFileLock(handoffLock(directory), async () => {
    const current = await readAgyAttach(directory);
    if (current?.id === state.id && current.phase === state.phase)
      await unlink(path(directory));
  });
}

export interface AgyAttachHooks {
  park(now: boolean): Promise<boolean>;
  resume(): Promise<void>;
}

/** Runs in the bridge: park only after the engine serializes an idle check. */
export class AgyAttachHandoff {
  private parked = false;
  private readonly directory: string;
  private readonly hooks: AgyAttachHooks;
  constructor(directory: string, hooks: AgyAttachHooks) {
    this.directory = directory;
    this.hooks = hooks;
  }
  async tick(): Promise<void> {
    const state = await readAgyAttach(this.directory);
    if (!state) return;
    if (state.phase === "requested") {
      await this.parkRequested(state);
      return;
    }
    if (state.phase === "parked" && !(await processIsAlive(state.requester)))
      await this.markResume(state);
    if (state.phase === "running" && !(await processIsAlive(state.tui)))
      await this.markResume(state);
    const next = await readAgyAttach(this.directory);
    if (next?.phase !== "resume") return;
    if (await processIsAlive(next.tui)) return;
    await this.resume(next);
  }
  private async parkRequested(state: AgyAttachState): Promise<void> {
    if (!(await processIsAlive(state.requester))) {
      // A busy park attempt can pause the engine before reaching `parked`.
      await this.resume(state);
      return;
    }
    if (await this.hooks.park(state.now)) {
      this.parked = true;
      await updateAgyAttach(this.directory, state.id, "parked");
    }
  }
  private async resume(state: AgyAttachState): Promise<void> {
    await this.hooks.resume();
    this.parked = false;
    await clearAgyAttach(this.directory, state);
  }
  private async markResume(state: AgyAttachState): Promise<void> {
    await updateAgyAttach(
      this.directory,
      state.id,
      "resume",
      undefined,
      state.phase,
    );
  }
  async restore(): Promise<void> {
    const state = await readAgyAttach(this.directory);
    if (!state) return;
    const requesterLive = await processIsAlive(state.requester);
    const tuiLive = await processIsAlive(state.tui);
    // No bridge has parked this request yet. Keep it for tick(), which owns
    // the serialized idle check after the supervisor starts.
    if (state.phase === "requested" && requesterLive) return;
    if (ownerIsActive(state.phase, requesterLive, tuiLive)) {
      if (!(await this.hooks.park(false)))
        throw new Error(
          "Cannot start ACP while an Antigravity terminal may own the session",
        );
      this.parked = true;
      return;
    }
    await this.markResume(state);
  }
  isParked(): boolean {
    return this.parked;
  }
}

function ownerIsActive(
  phase: AgyAttachState["phase"],
  requesterLive: boolean,
  tuiLive: boolean,
): boolean {
  switch (phase) {
    case "parked":
      return requesterLive;
    case "running":
      return requesterLive || tuiLive;
    case "resume":
      return tuiLive;
    case "requested":
      return false;
  }
}
