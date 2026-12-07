import { readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const shutdownTimeoutMs = 1_000;
export interface ClaudeOwner {
  pid: number;
  start: string | null;
  boot: string;
}
interface ProcessIdentity {
  pid: number;
  start: string;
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

function missing(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ESRCH")
  );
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

async function liveGroupMembers(pid: number): Promise<ProcessIdentity[]> {
  const members: ProcessIdentity[] = [];
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/u.test(entry)) continue;
    const member = Number(entry);
    const stat = await processStat(member);
    if (
      stat?.group === pid &&
      stat.session === pid &&
      stat.state !== "Z" &&
      stat.state !== "X"
    )
      members.push({ pid: member, start: stat.start });
  }
  return members;
}

async function remainingGroupState(
  pid: number,
  owned = false,
): Promise<"gone" | "owned" | "unknown"> {
  if (!(await liveGroupMembers(pid)).length) return "gone";
  return owned ? "owned" : "unknown";
}

async function groupState(
  owner: ClaudeOwner,
): Promise<"gone" | "owned" | "unknown"> {
  if (owner.boot !== currentBoot()) return "gone";
  if (owner.start === null) return remainingGroupState(owner.pid);
  const stat = await processStat(owner.pid);
  if (stat && stat.start !== owner.start) return "gone";
  const owned = stat?.group === owner.pid && stat.session === owner.pid;
  if (owned && stat.state !== "Z" && stat.state !== "X") return "owned";
  return remainingGroupState(owner.pid, owned);
}

export async function claudeGroupExited(owner: ClaudeOwner): Promise<boolean> {
  return (await groupState(owner)) === "gone";
}

async function signalGroup(
  owner: ClaudeOwner,
  members: ProcessIdentity[],
  signal: NodeJS.Signals,
): Promise<void> {
  const current = await liveGroupMembers(owner.pid);
  const known = new Map(members.map(({ pid, start }) => [pid, start]));
  if (!current.some(({ pid, start }) => known.get(pid) === start)) return;
  try {
    process.kill(-owner.pid, signal);
  } catch (error) {
    if (!missing(error)) throw error;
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
  const state = await groupState(owner);
  if (state === "gone") return;
  const members = state === "owned" ? await liveGroupMembers(owner.pid) : [];
  if ((await groupState(owner)) === "owned")
    await signalGroup(owner, members, "SIGTERM");
  if (await waitForGroup(owner)) return;
  await signalGroup(owner, members, "SIGKILL");
  if (!(await waitForGroup(owner)))
    throw new Error(
      `Cannot confirm exit of Claude Code process group ${String(owner.pid)}`,
    );
}

export function recordChild(
  pid: number,
  boot: string,
  record: (owner: ClaudeOwner) => void,
): ClaudeOwner {
  const owner: ClaudeOwner = { pid, start: null, boot };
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
