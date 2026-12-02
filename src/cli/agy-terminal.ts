import { delay } from "../core/runtime-util.js";
import { readAgyAttach } from "../core/agy-attach.js";
import { pathToFileURL } from "node:url";

// The bridge may resume after a dead requester. Before starting Antigravity,
// wait until the bridge can identify this child even if its parent exits.
export async function runAgyTerminal(
  argv: string[],
  replace = process.execve?.bind(process),
): Promise<void> {
  const [directory, request, command, ...args] = argv;
  if (!directory || !request || !command)
    throw new Error("Invalid attach invocation");
  const wait = AbortSignal.timeout(5000);
  while (!wait.aborted) {
    const state = await readAgyAttach(directory);
    if (state?.id !== request || state.phase === "resume")
      throw new Error(
        "Antigravity attach ended before the terminal was granted",
      );
    if (state.phase === "running" && state.tui?.pid === process.pid) {
      if (!replace)
        throw new Error(
          "This Node runtime cannot launch the Antigravity terminal",
        );
      const env = Object.fromEntries(
        Object.entries(process.env).flatMap(([key, value]) =>
          value === undefined ? [] : [[key, value]],
        ),
      );
      replace(
        "/bin/sh",
        ["sh", "-c", 'exec "$@"', "thc-attach", command, ...args],
        env,
      );
      return;
    }
    await delay(20, wait);
  }
  throw new Error("Timed out waiting for the Antigravity terminal handoff");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await runAgyTerminal(process.argv.slice(2));
