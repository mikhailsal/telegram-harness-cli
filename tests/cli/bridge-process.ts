import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const children: ChildProcessWithoutNullStreams[] = [];
/** Ends every stand-in that still runs; call it from `afterEach`. */
export function killBridges(): void {
  for (const child of children.splice(0))
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
}

export interface Bridge {
  pid: number;
  terms: () => number;
}
/**
 * A bridge stand-in that holds the folder lock. The first SIGTERM releases the
 * lock and exits 100 ms later; each SIGTERM is counted.
 */
export async function bridge(root: string, exitMs = 100): Promise<Bridge> {
  const module = pathToFileURL(join(process.cwd(), "src/core/lock.ts")).href;
  const code = `import { acquireDirectoryLock } from ${JSON.stringify(module)}; const lease = await acquireDirectoryLock(process.argv[1]); let terms = 0; process.on('SIGTERM', () => { terms += 1; console.log('TERM'); if (terms === 1) lease.release().then(() => setTimeout(() => process.exit(0), ${String(exitMs)})); }); console.log('READY'); setInterval(() => {}, 1000);`;
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", code, root],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  children.push(child);
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      reject(new Error(`child exited ${String(code)}`));
    });
    child.stdout.on("data", () => {
      if (output.includes("READY")) resolve();
    });
  });
  return {
    pid: child.pid ?? 0,
    terms: () => output.split("\n").filter((line) => line === "TERM").length,
  };
}
