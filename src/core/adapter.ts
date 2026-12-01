import type { HarnessAdapter } from "../adapters/contract.js";
import type { SearchProbeResult } from "../harnesses/contract.js";
import { harnessDefinition } from "../harnesses/registry.js";
import type { Store } from "../store/index.js";
import type { Config } from "./config.js";

// The open session must belong to the configured harness: a saved Codex
// descriptor means nothing to another harness.
function checkSavedHarness(config: Config, store: Store): void {
  const id = store.getCursor("active-session");
  const session = id ? store.getSession(id) : undefined;
  if (session?.endedAt !== null) return;
  if (!harnessDefinition(config).ownsSession(session.harness))
    throw new Error(
      "Configured harness differs from the saved session; finish the session before switching",
    );
}
export async function openAdapter(
  directory: string,
  config: Config,
  store: Store,
): Promise<HarnessAdapter> {
  if (
    store.getCursor("harness-switch") === config.harness &&
    !store.finishHarnessSwitch(config.harness, new Date().toISOString())
  )
    throw new Error("An unfinished harness switch requires an idle project");
  checkSavedHarness(config, store);
  return harnessDefinition(config).open({ directory, config, store });
}
export async function createFreshAdapter(
  directory: string,
  config: Config,
  store: Store,
): Promise<HarnessAdapter> {
  return harnessDefinition(config).fresh({ directory, config, store });
}
export function persistAdapter(
  adapter: HarnessAdapter,
  config: Config,
  store: Store,
  sessionId?: string,
): void {
  harnessDefinition(config).persist(adapter, store, sessionId);
}
export async function probeAdapterSearch(
  directory: string,
  config: Config,
  store: Store,
): Promise<SearchProbeResult> {
  checkSavedHarness(config, store);
  return harnessDefinition(config).probeSearch({ directory, config, store });
}
