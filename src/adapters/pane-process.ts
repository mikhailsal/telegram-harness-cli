import { readFile, realpath } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

/** What tells a process from a later one that got the same pid. */
export interface ProcessIdentity {
  pid: string;
  startTime: string;
}

export async function liveProcess(identity: ProcessIdentity): Promise<boolean> {
  try {
    const stat = await readFile(`/proc/${identity.pid}/stat`, "utf8");
    const fields = stat
      .slice(stat.lastIndexOf(")") + 2)
      .trim()
      .split(/\s+/u);
    if (!fields[19]) throw new Error("Cannot read pane process identity");
    return fields[0] !== "Z" && fields[19] === identity.startTime;
  } catch (error) {
    if (isGone(error)) return false;
    throw error;
  }
}
/** Waits for a process to end; false if it still runs after the timeout. */
export async function processEnds(
  identity: ProcessIdentity,
  timeoutMs: number,
  pollMs = 100,
): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (await liveProcess(identity)) {
    if (performance.now() >= deadline) return false;
    await sleep(pollMs);
  }
  return true;
}
function isGone(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ESRCH")
  );
}

/** Codex 0.178 hides its /proc links and environment, also from its own user. */
export function isHidden(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "EACCES" || error.code === "EPERM")
  );
}

/** The executable of a process, or of its command line when that is hidden. */
export async function processExecutable(pid: string): Promise<string> {
  try {
    return await realpath(`/proc/${pid}/exe`);
  } catch (error) {
    if (!isHidden(error)) throw error;
  }
  const command = await readFile(`/proc/${pid}/cmdline`, "utf8");
  const executable = command.split("\0")[0];
  if (!executable?.startsWith("/"))
    throw new Error("Cannot read process executable");
  return realpath(executable);
}

/** The working directory of a process, or undefined when it is hidden. */
export async function processDirectory(
  pid: string,
): Promise<string | undefined> {
  try {
    return await realpath(`/proc/${pid}/cwd`);
  } catch (error) {
    if (isHidden(error)) return undefined;
    throw error;
  }
}

/** The environment of a process, or undefined when it is hidden. */
export async function processEnvironment(
  pid: string,
): Promise<string[] | undefined> {
  try {
    return (await readFile(`/proc/${pid}/environ`, "utf8")).split("\0");
  } catch (error) {
    if (isHidden(error)) return undefined;
    throw error;
  }
}
