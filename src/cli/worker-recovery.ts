import { join } from "node:path";
import { ClaudeProcessCleanupError } from "../adapters/claudecode/index.js";
import { readRawConfig } from "../core/config.js";
import { acquireDirectoryLock } from "../core/lock.js";
import { recoverClaudeOwner } from "../harnesses/claudecode.js";
import { recoverStoppedFreehand } from "../harnesses/freehand.js";
import { Store } from "../store/index.js";
import { CliError } from "./errors.js";
import { exists } from "./paths.js";

const workers = {
  claudecode: { name: "Claude Code", recover: recoverClaudeOwner },
  freehand: { name: "Freehand", recover: recoverStoppedFreehand },
};

async function configuredWorker(directory: string) {
  const config = await readRawConfig(directory).catch(() => undefined);
  if (!config || typeof config !== "object" || !("harness" in config)) return;
  const { harness } = config;
  if (harness === "claudecode" || harness === "freehand")
    return workers[harness];
}

/** Ends the agent process that a stopped bridge may have left running. */
export async function recoverWorkerAfterStop(directory: string): Promise<void> {
  const worker = await configuredWorker(directory);
  if (!worker) return;
  const path = join(directory, ".thc", "store.db");
  if (!(await exists(path))) return;
  const lease = await acquireDirectoryLock(directory);
  try {
    const store = new Store(path, true);
    try {
      await worker.recover(store, directory);
    } finally {
      store.close();
    }
  } catch (error) {
    throw new CliError(
      "E_DEPENDENCY",
      error instanceof ClaudeProcessCleanupError
        ? error.message
        : `Could not verify that the previous ${worker.name} worker stopped`,
      "thc doctor",
      4,
    );
  } finally {
    await lease.release();
  }
}
