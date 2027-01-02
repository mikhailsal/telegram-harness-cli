import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { freehandHome } from "../adapters/freehand/files.js";
import type { FreehandSession } from "../adapters/freehand/index.js";
import { recoverHarnessSwitch } from "../core/adapter.js";
import { processIdentity } from "../core/agy-attach.js";
import type { Config } from "../core/config.js";
import { acquireDirectoryLock, readLockOwner } from "../core/lock.js";
import {
  adoptFreehandSession,
  currentFreehandSession,
} from "../harnesses/freehand.js";
import { harnessDefinition } from "../harnesses/registry.js";
import { openStore, type Store } from "../store/index.js";
import { stop } from "./admin.js";
import { allowedFlags, type Arguments } from "./arguments.js";
import type { CliDependencies } from "./context.js";
import { CliError, usage } from "./errors.js";
import { findFreehandSession } from "./freehand-session.js";
import { serviceDirectories } from "./init-options.js";
import { exists } from "./paths.js";
import { activeService, startService } from "./service-unit.js";
import { withSetupLock } from "./setup-lock.js";

// Never the name of an agent, so an interrupted command is not taken for a
// finished switch to another one.
const reservation = "resume";

function busy(): CliError {
  return new CliError(
    "E_CONFIG",
    "Cannot change the conversation while a task is active",
    "Wait for the bridge to become idle and rerun thc resume",
    3,
  );
}
function notStarted(): CliError {
  return new CliError(
    "E_CONFIG",
    "The bridge has not run in this folder yet",
    "thc init",
    3,
  );
}

/** The folder name of the running service; none when no bridge runs. */
async function runningService(
  directory: string,
  deps: CliDependencies,
): Promise<string | undefined> {
  const folder = await realpath(directory);
  const owner = await readLockOwner(folder);
  if (!owner) return;
  const names = await serviceDirectories(directory, folder);
  const service = await activeService(names, deps, owner.pid);
  if (service !== undefined) return service;
  throw new CliError(
    "E_ALREADY_RUNNING",
    "The bridge does not run as the service of this folder, so thc cannot restart it",
    "Run thc stop, then rerun thc resume and start the bridge again",
    3,
  );
}

/** Keeps new tasks from starting until the bridge has stopped. */
async function reserve(config: Config, store: Store): Promise<() => void> {
  const identity = await processIdentity(process.pid);
  if (!identity) throw new Error("Cannot identify the thc resume process");
  const owner = JSON.stringify(identity);
  await recoverHarnessSwitch(config, store);
  if (!store.reserveHarnessSwitch(reservation, owner)) throw busy();
  return () => {
    store.releaseHarnessSwitch(reservation, owner);
  };
}

async function adopt(
  directory: string,
  store: Store,
  session: FreehandSession,
  release: () => void,
  deps: CliDependencies,
): Promise<void> {
  // The messages of stop are not the result of this command.
  await stop(directory, { ...deps, stdout: deps.stderr });
  const lock = await acquireDirectoryLock(directory);
  try {
    // The lock keeps the bridge away from here on.
    release();
    const now = new Date(deps.now()).toISOString();
    if (!adoptFreehandSession(store, session, now)) throw busy();
  } finally {
    await lock.release();
  }
}

/** Returns whether the bridge runs now. */
async function change(
  directory: string,
  config: Config,
  store: Store,
  session: FreehandSession,
  deps: CliDependencies,
): Promise<boolean> {
  const service = await runningService(directory, deps);
  const release = await reserve(config, store);
  try {
    await adopt(directory, store, session, release, deps);
  } finally {
    release();
    // Also after a failure: the bridge ran before this command.
    if (service !== undefined) await startService(service, deps);
  }
  return service !== undefined;
}

async function resumeFreehand(
  directory: string,
  config: Config,
  requested: string,
  deps: CliDependencies,
): Promise<{ session: string; running: boolean }> {
  const home = freehandHome(deps.env, directory, deps.home);
  const session = await findFreehandSession(home, directory, requested);
  const database = join(directory, ".thc", "store.db");
  if (!(await exists(database))) throw notStarted();
  const store = openStore(database);
  try {
    if (!store.getCursor("entity-id")) throw notStarted();
    const running =
      currentFreehandSession(store)?.id === session.id
        ? Boolean(await readLockOwner(directory))
        : await change(directory, config, store, session, deps);
    return { session: session.id, running };
  } finally {
    store.close();
  }
}

/** Makes Telegram continue a conversation that began in the terminal. */
export async function resume(
  args: Arguments,
  deps: CliDependencies,
  directory: string,
  config: Config,
): Promise<void> {
  allowedFlags(args, []);
  const [requested, ...extra] = args.positionals;
  if (!requested || extra.length)
    throw usage("resume requires one conversation ID");
  if (config.harness !== "freehand")
    throw new CliError(
      "E_DEPENDENCY",
      `thc resume does not support ${harnessDefinition(config).displayName}`,
      "Start the conversation in Telegram",
      4,
    );
  const result = await withSetupLock(
    deps.home,
    `project:${await realpath(directory)}`,
    () => resumeFreehand(directory, config, requested, deps),
  );
  deps.stdout(
    args.flags.has("json")
      ? `${JSON.stringify(result)}\n`
      : `Telegram continues conversation ${result.session}.\n${result.running ? "" : "The bridge is stopped; start it with thc init.\n"}`,
  );
}
