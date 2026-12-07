import { readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const shutdownTimeoutMs = 1_000;
export const claudeWorkerMarker = "THC_CLAUDE_WORKER_ID";

export interface ClaudeOwner {
  pid: number;
  start: string | null;
  boot: string;
  marker?: string | undefined;
}
interface ProcessIdentity {
  pid: number;
  start: string;
}
type ClaudeGroup =
  | { state: "gone" | "unknown" }
  | { state: "owned"; members: ProcessIdentity[] };

export class ClaudeProcessCleanupError extends Error {
  constructor(pid: number, options?: ErrorOptions & { group?: boolean }) {
    const owner = options?.group
      ? `process group ${String(pid)}`
      : `process (PID ${String(pid)})`;
    super(
      `A previous Claude Code ${owner} is still running or its exit could not be verified. Check the remaining processes and run thc doctor`,
      options,
    );
    this.name = "ClaudeProcessCleanupError";
  }
}

let bootId: string | undefined;

export function currentBoot(): string {
  return (bootId ??= readFileSync(
    "/proc/sys/kernel/random/boot_id",
    "utf8",
  ).trim());
}

export function within<T>(work: Promise<T>, ms: number): Promise<T> {
  const expired = Promise.withResolvers<never>();
  const timeout = new Error("Claude Code did not respond in time");
  const timer = setTimeout(expired.reject, ms, timeout).unref();
  return Promise.race([work, expired.promise]).finally(() => {
    clearTimeout(timer);
  });
}

function errorCode(error: unknown): unknown {
  if (error instanceof Error && "code" in error) return error.code;
}

function missing(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ESRCH";
}

function denied(error: unknown): boolean {
  const code = errorCode(error);
  return code === "EACCES" || code === "EPERM";
}

function processAccess(pid: number): "allowed" | "denied" | "gone" {
  try {
    process.kill(pid, 0);
    return "allowed";
  } catch (error) {
    if (denied(error)) return "denied";
    if (missing(error)) return "gone";
    throw error;
  }
}

function parseProcessStat(line: string) {
  const [state, , group, session, ...rest] = line
    .slice(line.lastIndexOf(")") + 2)
    .split(" ");
  const start = rest[15];
  if (!state || !group || !session || !start)
    throw new Error("Cannot verify Claude Code process identity");
  return { state, group: Number(group), session: Number(session), start };
}

async function processStat(pid: number) {
  try {
    return parseProcessStat(
      await readFile(`/proc/${String(pid)}/stat`, "utf8"),
    );
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

type ProcessStat = ReturnType<typeof parseProcessStat>;

async function scannedStat(
  pid: number,
): Promise<ProcessStat | "unreadable" | undefined> {
  try {
    return await processStat(pid);
  } catch (error) {
    // A restricted procfs can list unrelated processes whose stat is unreadable.
    if (!denied(error)) throw error;
    if (processAccess(pid) === "allowed") return "unreadable";
  }
}

function inGroup(
  stat: ProcessStat | undefined,
  pid: number,
): stat is ProcessStat {
  return stat?.group === pid && stat.session === pid;
}

function deadProcess(stat: ProcessStat): boolean {
  return stat.state === "Z" || stat.state === "X";
}

async function scanGroup(pid: number) {
  const members: ProcessIdentity[] = [];
  let sawDeadMember = false;
  let incomplete = false;
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/u.test(entry)) continue;
    const member = Number(entry);
    const stat = await scannedStat(member);
    if (stat === "unreadable") {
      incomplete = true;
      continue;
    }
    if (!inGroup(stat, pid)) continue;
    if (deadProcess(stat)) sawDeadMember = true;
    else members.push({ pid: member, start: stat.start });
  }
  return { members, sawDeadMember, incomplete };
}

async function stillInGroup(
  group: number,
  member: ProcessIdentity,
): Promise<boolean> {
  const stat = await scannedStat(member.pid);
  return (
    stat !== "unreadable" &&
    inGroup(stat, group) &&
    !deadProcess(stat) &&
    stat.start === member.start
  );
}

async function hasMarker(pid: number, marker: string): Promise<boolean> {
  try {
    const environment = await readFile(`/proc/${String(pid)}/environ`, "utf8");
    return environment.split("\0").includes(`${claudeWorkerMarker}=${marker}`);
  } catch (error) {
    if (missing(error) || denied(error)) return false;
    throw error;
  }
}

function identifiesLeader(
  owner: ClaudeOwner,
  stat: ProcessStat | undefined,
): boolean {
  return (
    stat?.group === owner.pid &&
    stat.session === owner.pid &&
    stat.start === owner.start
  );
}

async function verifiedMembers(
  owner: ClaudeOwner,
  leader: ProcessStat | undefined,
  members: ProcessIdentity[],
): Promise<ProcessIdentity[]> {
  if (owner.start === null) return [];
  // Bind the members scan to the same leader before and after enumeration.
  if (identifiesLeader(owner, leader)) {
    const currentLeader = await processStat(owner.pid);
    if (identifiesLeader(owner, currentLeader)) return members;
  }
  if (!owner.marker) return [];
  const verified: ProcessIdentity[] = [];
  for (const member of members) {
    const matches = await hasMarker(member.pid, owner.marker);
    if (matches && (await stillInGroup(owner.pid, member)))
      verified.push(member);
  }
  return verified;
}

function emptyGroupState(pid: number, sawDeadMember: boolean): ClaudeGroup {
  const access = processAccess(-pid);
  // A signal-zero probe also succeeds for zombies. An empty scan with a
  // successful probe and no observed zombie leaves the group's state unknown.
  if (access === "gone" || (access === "allowed" && sawDeadMember))
    return { state: "gone" };
  return { state: "unknown" };
}

async function groupState(owner: ClaudeOwner): Promise<ClaudeGroup> {
  if (owner.boot !== currentBoot() || processAccess(-owner.pid) === "gone")
    return { state: "gone" };
  const leader = await processStat(owner.pid);
  if (owner.start !== null && leader && leader.start !== owner.start)
    return { state: "gone" };
  const { members, sawDeadMember, incomplete } = await scanGroup(owner.pid);
  if (!members.length)
    return emptyGroupState(owner.pid, sawDeadMember && !incomplete);
  const verified = await verifiedMembers(owner, leader, members);
  return verified.length
    ? { state: "owned", members: verified }
    : { state: "unknown" };
}

export async function claudeGroupExited(owner: ClaudeOwner): Promise<boolean> {
  return (await groupState(owner)).state === "gone";
}

async function signalGroup(
  owner: ClaudeOwner,
  members: ProcessIdentity[],
  signal: NodeJS.Signals,
): Promise<void> {
  for (const member of members) {
    if (!(await stillInGroup(owner.pid, member))) continue;
    try {
      process.kill(-owner.pid, signal);
    } catch (error) {
      if (!missing(error)) throw error;
    }
    return;
  }
}

async function waitForGroup(owner: ClaudeOwner): Promise<boolean> {
  const deadline = performance.now() + shutdownTimeoutMs;
  do {
    if (await claudeGroupExited(owner)) return true;
    await delay(50);
  } while (performance.now() < deadline);
  return false;
}

export async function stopClaudeGroup(owner: ClaudeOwner): Promise<void> {
  try {
    const group = await groupState(owner);
    if (group.state === "gone") return;
    if (group.state === "owned")
      await signalGroup(owner, group.members, "SIGTERM");
    if (await waitForGroup(owner)) return;
    if (group.state === "owned")
      await signalGroup(owner, group.members, "SIGKILL");
    if (await waitForGroup(owner)) return;
  } catch (cause) {
    throw new ClaudeProcessCleanupError(owner.pid, { cause, group: true });
  }
  throw new ClaudeProcessCleanupError(owner.pid, { group: true });
}

export function recordChild(
  pid: number,
  boot: string,
  record: (owner: ClaudeOwner) => void,
  marker?: string,
): ClaudeOwner {
  const owner: ClaudeOwner = {
    pid,
    start: null,
    boot,
    ...(marker && { marker }),
  };
  try {
    const stat = parseProcessStat(
      readFileSync(`/proc/${String(pid)}/stat`, "utf8"),
    );
    if (stat.group !== pid || stat.session !== pid)
      throw new Error("Cannot identify the Claude Code child process group");
    owner.start = stat.start;
    return owner;
  } finally {
    // Preserve a launch guard even if identity collection fails.
    record(owner);
  }
}
