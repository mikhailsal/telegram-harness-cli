import { readFile, realpath } from "node:fs/promises";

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
