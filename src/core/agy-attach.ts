import { randomUUID } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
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

function path(directory: string): string {
  return join(directory, ".thc", agyAttachFile);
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
  const prior = await readAgyAttach(directory);
  if (prior) {
    const live = await processIsAlive(prior.tui ?? prior.requester);
    if (live)
      throw new Error("Another agy attach handoff is already in progress");
    await clearAgyAttach(directory);
  }
  const state: AgyAttachState = {
    id: randomUUID(),
    phase: "requested",
    now,
    requester,
  };
  await atomicJson(path(directory), state);
  return state;
}

export async function updateAgyAttach(
  directory: string,
  id: string,
  phase: AgyAttachState["phase"],
  tui?: ProcessIdentity,
): Promise<boolean> {
  const current = await readAgyAttach(directory);
  if (current?.id !== id) return false;
  await atomicJson(path(directory), {
    ...current,
    phase,
    ...(tui ? { tui } : {}),
  });
  return true;
}

export async function clearAgyAttach(directory: string): Promise<void> {
  await unlink(path(directory)).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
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
      if (!(await processIsAlive(state.requester))) {
        // park(false) may have paused the engine before it noticed busy work.
        // A dead requester must always release that pause, even if this
        // handoff never reached the parked phase.
        await this.hooks.resume();
        this.parked = false;
        await clearAgyAttach(this.directory);
        return;
      }
      if (await this.hooks.park(state.now)) {
        this.parked = true;
        await updateAgyAttach(this.directory, state.id, "parked");
      }
      return;
    }
    if (state.phase === "parked" && !(await processIsAlive(state.requester)))
      await updateAgyAttach(this.directory, state.id, "resume");
    if (state.phase === "running" && !(await processIsAlive(state.tui)))
      await updateAgyAttach(this.directory, state.id, "resume");
    const next = await readAgyAttach(this.directory);
    if (next?.phase !== "resume") return;
    await this.hooks.resume();
    this.parked = false;
    await clearAgyAttach(this.directory);
  }
  async restore(): Promise<void> {
    const state = await readAgyAttach(this.directory);
    if (!state) return;
    const requesterLive = await processIsAlive(state.requester);
    const tuiLive = await processIsAlive(state.tui);
    // No bridge has parked this request yet. Keep it for tick(), which owns
    // the serialized idle check after the supervisor starts.
    if (state.phase === "requested" && requesterLive) return;
    const ownerActive =
      (state.phase === "parked" && requesterLive) ||
      (state.phase === "running" && (requesterLive || tuiLive));
    if (ownerActive) {
      if (await this.hooks.park(false)) {
        this.parked = true;
      }
      // Keep the persisted owner and phase. A later tick can retry parking;
      // changing it to resume here could reopen ACP beside a live TUI.
      return;
    }
    await updateAgyAttach(this.directory, state.id, "resume");
  }
  isParked(): boolean {
    return this.parked;
  }
}
