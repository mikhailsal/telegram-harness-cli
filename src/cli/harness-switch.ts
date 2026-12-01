import { join } from "node:path";
import type { Config } from "../core/config.js";
import { processIsAlive, readAgyAttach } from "../core/agy-attach.js";
import { acquireDirectoryLock } from "../core/lock.js";
import { atomicJson } from "../core/state.js";
import { assertAgyProcessExited } from "../harnesses/agy.js";
import { openStore } from "../store/index.js";
import { stop } from "./admin.js";
import type { CliDependencies } from "./context.js";
import { CliError } from "./errors.js";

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

export async function switchHarness(
  directory: string,
  previous: Config,
  config: Config,
  deps: CliDependencies,
): Promise<void> {
  const database = join(directory, ".thc", "store.db");
  const configPath = join(directory, ".thc", "config.json");
  const store = openStore(database);
  let savedConfig = false;
  try {
    await assertNoAttach(directory);
    if (!store.reserveHarnessSwitch(config.harness)) throw busy();
    try {
      await stop(directory, deps);
      const lock = await acquireDirectoryLock(directory);
      try {
        await assertNoAttach(directory);
        if (previous.harness === "agy") await assertAgyProcessExited(store);
        await atomicJson(configPath, config);
        savedConfig = true;
        if (
          !store.finishHarnessSwitch(
            config.harness,
            new Date(deps.now()).toISOString(),
          )
        )
          throw busy();
      } finally {
        await lock.release();
      }
    } finally {
      // Keep a durable intent after the config rename so the next start can
      // complete the state transition if this process exits between writes.
      if (!savedConfig) store.setCursor("harness-switch", "");
    }
  } finally {
    store.close();
  }
}
