import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { loadConfig, parseConfig, type Config } from "../core/config.js";
import { hasTrustedClaudeOnPath } from "../harnesses/claude-policy.js";
import {
  agyModes,
  harnessIds,
  type AgyMode,
  type HarnessId,
} from "../harnesses/ids.js";
import { openStore, readStoreIdentity } from "../store/index.js";
import type { Arguments } from "./arguments.js";
import { flag } from "./arguments.js";
import type { CliDependencies } from "./context.js";
import { CliError } from "./errors.js";
import { programVersion } from "./agy.js";
import { sharesSchema } from "./install.js";
import { prompt } from "./onboarding.js";
import { exists } from "./paths.js";

export async function loadPriorConfig(
  args: Arguments,
  directory: string,
): Promise<Config | undefined> {
  if (
    (await exists(join(directory, ".thc", "config.json"))) ||
    args.flags.has("update") ||
    flag(args, "to")
  )
    return loadConfig(directory);
}

async function resolvesTo(path: string, target: string): Promise<boolean> {
  try {
    return (await realpath(path)) === target;
  } catch {
    // A folder that is gone or cannot be resolved is not this project.
    return false;
  }
}
/**
 * Keep the identity of a legacy symlinked project when it still resolves here.
 * A store that exists but cannot be read stops setup: guessing would give the
 * project a second service name that its own store then rejects.
 */
export async function configuredDirectory(canonical: string): Promise<string> {
  const database = join(canonical, ".thc", "store.db");
  if (!(await exists(database))) return canonical;
  const saved = readStoreIdentity(database)?.directory;
  if (saved && isAbsolute(saved) && (await resolvesTo(saved, canonical)))
    return saved;
  return canonical;
}
/**
 * The name the folder's service was set up under, for any spelling of the
 * folder. An unreadable folder or store keeps the given name.
 */
export async function serviceDirectory(directory: string): Promise<string> {
  try {
    return await configuredDirectory(await realpath(directory));
  } catch {
    return directory;
  }
}
/**
 * The names the service of `folder`, the real path of `given`, may run under:
 * the one its store keeps and the spelling the folder was given. A legacy
 * project set up through a symlink keeps that name even when its store does
 * not record it (#21).
 */
export async function serviceDirectories(
  given: string,
  folder: string,
): Promise<string[]> {
  const saved = await serviceDirectory(folder);
  const spelled = resolve(given);
  return saved === spelled ? [saved] : [saved, spelled];
}
export async function installedTarget(
  args: Arguments,
  directory: string,
  existing: boolean,
): Promise<string | undefined> {
  const target = flag(args, "to");
  if (target || !existing || args.flags.has("update")) return target;
  const path = join(directory, ".thc", "version");
  return (await exists(path))
    ? (await readFile(path, "utf8")).trim()
    : undefined;
}
export async function alreadyRunning(
  args: Arguments,
  directory: string,
  deps: CliDependencies,
  running: (directory: string, deps: CliDependencies) => Promise<boolean>,
): Promise<boolean> {
  if (
    args.flags.has("no-start") ||
    args.flags.has("update") ||
    flag(args, "to") ||
    (args.flags.has("force") && !args.flags.has("require-first-answer"))
  )
    return false;
  return running(directory, deps);
}
function sameTokenFile(
  token: Config["token"],
  path: string,
  directory: string,
): boolean {
  return "file" in token && resolve(directory, token.file) === resolve(path);
}

function harnessByName(name: string): HarnessId {
  const harness = harnessIds.find((id) => id === name);
  if (harness) return harness;
  throw new CliError(
    "E_USAGE",
    `Expected --harness ${harnessIds.join(" | ")}`,
    "thc init --help",
    2,
  );
}

export function requestedHarness(args: Arguments): HarnessId | undefined {
  const harness = flag(args, "harness");
  return harness === undefined ? undefined : harnessByName(harness);
}

export function requestedAgyMode(
  args: Arguments,
  harness: HarnessId | undefined,
): AgyMode | undefined {
  const mode = flag(args, "agy-adapter");
  if (mode === undefined) return;
  const valid = agyModes.find((value) => value === mode);
  if (harness === "agy" && valid) return valid;
  throw new CliError(
    "E_USAGE",
    "Use --agy-adapter acp | tmux with --harness agy",
    "thc init --help",
    2,
  );
}
export function changesHarness(args: Arguments, prior?: Config): boolean {
  const target = requestedHarness(args);
  const mode = requestedAgyMode(args, target ?? prior?.harness);
  if (!prior) return false;
  if (target !== undefined && target !== prior.harness) return true;
  return mode !== undefined && mode !== prior.agy.adapter;
}
export async function chooseHarness(
  requested: HarnessId | undefined,
  directory: string,
  deps: CliDependencies,
): Promise<HarnessId> {
  if (requested) return requested;
  const installed = await Promise.all(
    harnessIds.map((id) =>
      id === "claudecode"
        ? Promise.resolve(hasTrustedClaudeOnPath(directory, deps.env))
        : programVersion(id, directory, deps),
    ),
  );
  const available = harnessIds.filter((_, index) => installed[index]);
  const suggested = available[0] ?? "codex";
  if (available.length < 2 || !deps.isTTY) return suggested;
  const answer = (
    await prompt(`Coding agent (${available.join(" | ")}) [${suggested}]: `)
  )
    .trim()
    .toLowerCase();
  return answer ? harnessByName(answer) : suggested;
}

export function switchedConfig(
  args: Arguments,
  prior?: Config,
): Config | undefined {
  if (!prior || !changesHarness(args, prior)) return;
  const harness = requestedHarness(args) ?? prior.harness;
  const mode = requestedAgyMode(args, harness);
  const config = parseConfig({
    ...prior,
    harness,
    sandbox: flag(args, "sandbox") ?? prior.sandbox,
    agy: { ...prior.agy, adapter: mode ?? prior.agy.adapter },
  });
  // Older compatible releases reject the config keys of newer harnesses.
  if (prior.harness === "claudecode") delete config.claudecode;
  if (prior.harness === "freehand") delete config.freehand;
  return config;
}
/**
 * A configured folder keeps its saved settings. An explicit setting that
 * contradicts them is an error rather than a silently ignored flag.
 */
export function assertSettingsMatch(
  args: Arguments,
  saved: Config,
  directory: string,
  changingHarness = false,
): void {
  const sandbox = flag(args, "sandbox");
  const userId = flag(args, "user-id");
  const tokenFile = flag(args, "token-file");
  const differing = [
    !changingHarness && sandbox !== undefined && sandbox !== saved.sandbox
      ? "--sandbox"
      : "",
    userId !== undefined && !saved.allowlist.includes(Number(userId))
      ? "--user-id"
      : "",
    tokenFile !== undefined && !sameTokenFile(saved.token, tokenFile, directory)
      ? "--token-file"
      : "",
  ].filter(Boolean);
  if (differing.length === 0) return;
  throw new CliError(
    "E_CONFIG",
    `${differing.join(", ")} would change the saved configuration of ${directory}`,
    `Edit ${join(directory, ".thc", "config.json")}, then run thc stop and thc init so the bridge restarts with the new settings`,
    3,
  );
}
export function reportCliPath(deps: CliDependencies): void {
  const bin = join(deps.home, ".local", "bin");
  if (!(deps.env.PATH ?? "").split(":").includes(bin))
    deps.stdout(`The CLI is available at ${join(bin, "thc")}.\n`);
}
/**
 * How setup treats the first-answer onboarding. Its cursors live in the
 * project store, which this executable may open only when the selected
 * version uses the same schema. Otherwise opening it would migrate the store
 * past what that version can read, so setup leaves the store alone.
 */
export type Onboarding = "new" | "resume" | "skip";
export async function onboardingFor(
  home: string,
  version: string,
  existing: boolean,
): Promise<Onboarding> {
  if (!(await sharesSchema(home, version))) return "skip";
  return existing ? "resume" : "new";
}
/**
 * A new configuration starts the onboarding conversation. So does a
 * configured folder that never delivered an answer, for example after an
 * earlier run saved the configuration and then failed to start the service.
 */
export function markFirstRun(
  directory: string,
  onboarding: Onboarding,
  start: string,
  requireFirstAnswer = false,
): boolean {
  if (onboarding === "skip") return false;
  const store = openStore(join(directory, ".thc", "store.db"));
  try {
    const firstRun =
      requireFirstAnswer ||
      onboarding === "new" ||
      !store.getCursor("first-delivery-at");
    if (firstRun) {
      store.setCursor("first-answer-since", start);
      store.setCursor("first-delivery-at", "");
      store.setCursor("welcome-pending", start);
    }
    return firstRun;
  } finally {
    store.close();
  }
}
