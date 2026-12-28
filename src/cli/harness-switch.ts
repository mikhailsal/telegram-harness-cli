import { join } from "node:path";
import { liveProcess, processEnds } from "../adapters/pane-process.js";
import type { Config } from "../core/config.js";
import {
  processIdentity,
  processIsAlive,
  readAgyAttach,
} from "../core/agy-attach.js";
import {
  harnessSwitchTarget,
  openAdapter,
  recoverHarnessSwitch,
} from "../core/adapter.js";
import { acquireDirectoryLock } from "../core/lock.js";
import { atomicJson } from "../core/state.js";
import { assertAgyProcessExited } from "../harnesses/agy.js";
import { assertClaudeProcessExited } from "../harnesses/claudecode.js";
import { assertFreehandProcessExited } from "../harnesses/freehand.js";
import { parseDescriptor } from "../harnesses/codex-adapters.js";
import { harnessDefinition } from "../harnesses/registry.js";
import { openStore, type Store } from "../store/index.js";
import { stop } from "./admin.js";
import type { CliDependencies } from "./context.js";
import { CliError } from "./errors.js";
import { pinInstalledVersion } from "./install.js";

function busy(): CliError {
  return new CliError(
    "E_CONFIG",
    "Cannot switch harness while a turn or approval is active",
    "Wait for the bridge to become idle and rerun thc init",
    3,
  );
}

async function assertNoAttach(directory: string): Promise<void> {
  const handoff = await readAgyAttach(directory);
  if (handoff && (await processIsAlive(handoff.tui ?? handoff.requester)))
    throw new CliError(
      "E_CONFIG",
      "Cannot switch harness during an Antigravity terminal attach",
      "Exit the attached terminal and rerun thc init",
      3,
    );
}

async function releasePrevious(
  directory: string,
  config: Config,
  store: Store,
  deps: CliDependencies,
): Promise<void> {
  if (config.harness === "agy") {
    if (config.agy.adapter === "acp") return assertAgyProcessExited(store);
    if (store.getCursor("adapter-descriptor"))
      await terminatePrevious(directory, config, store, deps);
    return;
  }
  if (config.harness === "claudecode") return assertClaudeProcessExited(store);
  if (config.harness === "freehand") return assertFreehandProcessExited(store);
  await releaseCodex(directory, config, store, deps);
}

async function releaseCodex(
  directory: string,
  config: Config,
  store: Store,
  deps: CliDependencies,
): Promise<void> {
  const id = store.getCursor("active-session");
  if (!id || store.getSession(id)?.harness !== "codex-tmux") return;
  const descriptor = parseDescriptor(
    store.getCursor("adapter-descriptor") ?? "",
  );
  if (descriptor.kind !== "tmux")
    throw new Error("The saved Codex tmux descriptor is missing");
  const { identity } = descriptor.descriptor;
  if (!(await liveProcess(identity))) return;
  // The configuration may already name the other mode.
  const codex = { ...config.codex, adapter: "tmux" as const };
  try {
    await terminatePrevious(directory, { ...config, codex }, store, deps);
  } catch (error) {
    // Stopping the bridge service ends the same tmux server at this moment.
    if (!(await processEnds(identity, 10_000))) throw error;
  }
}

async function terminatePrevious(
  directory: string,
  config: Config,
  store: Store,
  deps: CliDependencies,
): Promise<void> {
  const adapter = await (deps.openAdapter ?? openAdapter)(
    directory,
    config,
    store,
  );
  try {
    await harnessDefinition(config).terminate(adapter);
  } finally {
    await adapter.close();
  }
}

export async function switchHarness(
  directory: string,
  previous: Config,
  config: Config,
  version: string,
  deps: CliDependencies,
): Promise<void> {
  const database = join(directory, ".thc", "store.db");
  const configPath = join(directory, ".thc", "config.json");
  const identity = await processIdentity(process.pid);
  if (!identity) throw new Error("Cannot identify the harness-switch process");
  const owner = JSON.stringify(identity);
  const target = harnessSwitchTarget(config);
  const store = openStore(database);
  let savedConfig = false;
  try {
    await assertNoAttach(directory);
    await recoverHarnessSwitch(previous, store);
    if (!store.reserveHarnessSwitch(target, owner)) throw busy();
    try {
      await stop(directory, deps);
      const lock = await acquireDirectoryLock(directory);
      try {
        await assertNoAttach(directory);
        await releasePrevious(directory, previous, store, deps);
        if (!store.canFinishHarnessSwitch(target)) throw busy();
        // The prepared version supports both configs if setup exits here.
        await pinInstalledVersion(directory, version);
        await atomicJson(configPath, config);
        savedConfig = true;
        if (
          !store.finishHarnessSwitch(target, new Date(deps.now()).toISOString())
        )
          throw busy();
      } finally {
        await lock.release();
      }
    } finally {
      // Keep a durable intent after the config rename so the next start can
      // complete the state transition if this process exits between writes.
      if (!savedConfig) store.releaseHarnessSwitch(target, owner);
    }
  } finally {
    store.close();
  }
}
