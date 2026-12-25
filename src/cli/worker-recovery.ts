import { join } from "node:path";
import { z } from "zod";
import { ClaudeProcessCleanupError } from "../adapters/claudecode/index.js";
import { isMissingFile } from "../adapters/freehand/files.js";
import { readRawConfig } from "../core/config.js";
import { acquireDirectoryLock } from "../core/lock.js";
import { recoverClaudeOwner } from "../harnesses/claudecode.js";
import { recoverStoppedFreehand } from "../harnesses/freehand.js";
import { harnessIds } from "../harnesses/ids.js";
import { Store } from "../store/index.js";
import { CliError } from "./errors.js";
import { exists } from "./paths.js";

const harnessSchema = z.object({ harness: z.enum(harnessIds).optional() });

interface SavedWorker {
  name: string;
  recover(store: Store, directory: string): Promise<void>;
}
const claudecode: SavedWorker = {
  name: "Claude Code",
  recover: recoverClaudeOwner,
};
const freehand: SavedWorker = {
  name: "Freehand",
  recover: recoverStoppedFreehand,
};
// Each check does nothing without a saved record of its own agent.
const anyWorker: SavedWorker = {
  name: "agent",
  recover: async (store, directory) => {
    const checks = [claudecode, freehand].map((worker) =>
      worker.recover(store, directory),
    );
    // One failure must not leave the other worker unchecked.
    await Promise.allSettled(checks);
    await Promise.all(checks);
  },
};

async function configuredWorker(
  directory: string,
): Promise<SavedWorker | undefined> {
  const raw = await readRawConfig(directory).catch((error: unknown) => {
    if (isMissingFile(error)) return {};
    return undefined;
  });
  const config = harnessSchema.safeParse(raw);
  // A damaged configuration hides which agent the bridge ran, so the saved
  // records have to tell.
  if (!config.success) return anyWorker;
  const { harness } = config.data;
  if (harness === "claudecode") return claudecode;
  if (harness === "freehand") return freehand;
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
