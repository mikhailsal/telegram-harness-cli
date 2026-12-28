import type { HarnessAdapter } from "../adapters/contract.js";
import type { Config } from "../core/config.js";
import type { Store } from "../store/index.js";
import type { HarnessId } from "./ids.js";
import type { HarnessTelegram, Strings } from "./telegram.js";

export interface HarnessContext {
  directory: string;
  config: Config;
  store: Store;
}
export interface SearchProbeResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}
/** Everything the core needs to know about one harness. */
export interface HarnessDefinition {
  readonly id: HarnessId;
  readonly displayName: string;
  readonly telegram: HarnessTelegram;
  /** How a supervisor recovers after this harness process is confirmed gone. */
  readonly restartPolicy?: "resume-interrupted";
  /** Check local execution policy before starting the bridge. */
  preflight?(directory: string, config: Config): Promise<unknown>;
  /** A safe, copyable command to repair a harness login. */
  loginCommand?(config: Config): string;
  /** The `harness_sessions.harness` value of a new session. */
  sessionKind(config: Config): string;
  /** Whether a saved session row belongs to this harness. */
  ownsSession(kind: string): boolean;
  /** An adapter for the saved session, or for a new one when none is saved. */
  open(context: HarnessContext): Promise<HarnessAdapter>;
  /** An adapter that starts a new session. */
  fresh(context: HarnessContext): Promise<HarnessAdapter>;
  /** The saved descriptor of a newly activated session. */
  describe(adapter: HarnessAdapter, sessionId: string): string;
  persist(adapter: HarnessAdapter, store: Store, sessionId?: string): void;
  /** The harness session id stored in a saved descriptor. */
  externalId(descriptor: string): string;
  /** The saved session is gone for good and an idle bridge may replace it. */
  sessionLost(error: unknown, externalId: string, config: Config): boolean;
  /** The harness service is down and the bridge may start it. */
  mayStartService(error: unknown, config: Config): boolean;
  /** The harness service is down and only the owner can start it. */
  serviceDown(error: unknown, config: Config): boolean;
  /** What the owner has to do before the saved session can go on. */
  blocked?(error: unknown, strings: Strings): string | undefined;
  /** Ends the harness session behind an adapter that is being replaced. */
  terminate(adapter: HarnessAdapter): Promise<void>;
  /** Runs `thc search` inside the agent context for `thc doctor`. */
  probeSearch(context: HarnessContext): Promise<SearchProbeResult>;
}
