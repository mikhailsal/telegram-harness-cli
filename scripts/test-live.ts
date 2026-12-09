import { spawnSync } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  artifactFingerprint,
  LIVE_RECORD_SCHEMA,
  prepareBuild,
  releaseToolchain,
  requireReleaseToolchain,
  worktreeFingerprint,
} from "./release.ts";
import type { BuildResult, LiveRecord } from "./release.ts";
import { runAgyTmuxLive } from "./live-agy-tmux.ts";
import { runAgyLive } from "./live-agy.ts";
import { codexModes, type CodexMode } from "../src/harnesses/ids.ts";

const recordPath = ".quality/test-live.json";
function command(
  program: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): string {
  const result = spawnSync(program, args, {
    encoding: "utf8",
    timeout: 30000,
    env,
  });
  if (result.error || result.status !== 0)
    throw new Error(`${program} ${args.join(" ")} failed`);
  return result.stdout.trim();
}
export function newRecord(): LiveRecord {
  return {
    schema: LIVE_RECORD_SCHEMA,
    date: new Date().toISOString(),
    head: "",
    tree: "",
    version: "",
    codex: "",
    adapters: {},
    result: "failed",
    dirty: true,
    fingerprint: "",
    artifact: "",
    node: "",
    npm: "",
    platform: "",
    arch: "",
  };
}
export interface LiveSettings {
  model?: string;
  effort: string;
}
type Acceptance = (
  adapter: CodexMode,
  root: string,
  settings: LiveSettings,
) => Promise<void>;
export async function checkedScenario(
  root: string,
): Promise<{ acceptance: Acceptance }> {
  const artifact = artifactFingerprint(root);
  await cp(
    new URL("../tests/live/", import.meta.url),
    join(root, "tests/live"),
    {
      recursive: true,
    },
  );
  await mkdir(join(root, "tests/fakes"), { recursive: true });
  await cp(
    new URL("../tests/fakes/servers.ts", import.meta.url),
    join(root, "tests/fakes/servers.ts"),
  );
  const config = join(root, "vitest.live.config.mjs");
  await writeFile(
    config,
    `export default ${JSON.stringify({ cacheDir: join(root, ".live-cache"), test: { cache: false, fsModuleCache: false, include: ["tests/live/*.test.ts"] } })};\n`,
  );
  command(process.execPath, [
    join(root, "node_modules/vitest/vitest.mjs"),
    "run",
    "--root",
    root,
    "--config",
    config,
    "--configLoader",
    "native",
  ]);
  verifyArtifact(root, artifact);
  const loaded: unknown = await import(
    pathToFileURL(join(root, "tests/live/live-scenario.ts")).href
  );
  if (
    !loaded ||
    typeof loaded !== "object" ||
    !("acceptance" in loaded) ||
    typeof loaded.acceptance !== "function"
  )
    throw new Error("Live scenario is unavailable");
  verifyArtifact(root, artifact);
  return loaded as { acceptance: Acceptance };
}
function verifyArtifact(root: string, expected: string): void {
  if (artifactFingerprint(root) !== expected)
    throw new Error("Build artifact changed during live self-check");
}
export interface AcceptanceOperations {
  command: typeof command;
  fingerprint: typeof worktreeFingerprint;
  artifact: typeof artifactFingerprint;
  build: typeof prepareBuild;
  scenario: typeof checkedScenario;
  packageFile: () => Promise<string>;
  pinned: typeof releaseToolchain;
}
function operations(): AcceptanceOperations {
  return {
    command,
    fingerprint: worktreeFingerprint,
    artifact: artifactFingerprint,
    build: prepareBuild,
    scenario: checkedScenario,
    packageFile: () => readFile("package.json", "utf8"),
    pinned: releaseToolchain,
  };
}
const usage =
  "Usage: npm run test:live -- [--harness codex|agy|agy-tmux] [--offline] [--allow-dirty] [--model <id>] [--effort <level>]";
export function liveHarness(args: string[]): {
  harness: "codex" | "agy" | "agy-tmux";
  offline: boolean;
  args: string[];
} {
  const rest = args.slice(2);
  const index = rest.indexOf("--harness");
  const inline = rest.findIndex((arg) => arg.startsWith("--harness="));
  if (index !== -1 && inline !== -1) throw new Error(usage);
  const offline = rest.includes("--offline");
  if (index === -1 && inline === -1) return { harness: "codex", offline, args };
  const value = index !== -1 ? rest[index + 1] : rest[inline]?.slice(10);
  const harness = (["codex", "agy", "agy-tmux"] as const).find(
    (mode) => mode === value,
  );
  if (!harness) throw new Error(usage);
  const kept = rest.slice();
  if (index !== -1) kept.splice(index, 2);
  else kept.splice(inline, 1);
  if (offline) kept.splice(kept.indexOf("--offline"), 1);
  return { harness, offline, args: [...args.slice(0, 2), ...kept] };
}
/** Offline ACP acceptance: no model, login, Telegram, or release receipt. */
export function runAgyAcceptance(
  args: string[] = process.argv,
  runner: typeof command = command,
): void {
  const { harness, offline, args: filtered } = liveHarness(args);
  if (harness !== "agy" || !offline)
    throw new Error("Expected --harness agy --offline");
  if (filtered.length !== 2) throw new Error(usage);
  const vitest = join(process.cwd(), "node_modules/vitest/vitest.mjs");
  for (const [root, test] of [
    ["tests/core", "agy-runtime.test.ts"],
    ["tests/adapters/agy-acp", "adapter.test.ts"],
  ] as const)
    runner(process.execPath, [
      vitest,
      "run",
      "--root",
      join(process.cwd(), root),
      test,
    ]);
}
export async function runAgyRealAcceptance(
  args: string[] = process.argv,
): Promise<void> {
  const { harness, offline, args: filtered } = liveHarness(args);
  if (harness !== "agy" || offline || filtered.length !== 2)
    throw new Error(usage);
  await runAgyLive();
}
/**
 * The run pins its reasoning effort (low unless given) and, on request, its
 * model, so that the result does not depend on the Codex defaults of whoever
 * runs it.
 */
export function liveOptions(args: string[]): {
  allowDirty: boolean;
  settings: LiveSettings;
} {
  const options = { allowDirty: false, settings: { effort: "low" } };
  const settings: LiveSettings = options.settings;
  const rest = args.slice(2);
  while (rest.length) {
    const flag = rest.shift();
    if (flag === "--allow-dirty") {
      options.allowDirty = true;
      continue;
    }
    const value = rest.shift();
    if (!value || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value))
      throw new Error(usage);
    if (flag === "--model") settings.model = value;
    else if (flag === "--effort") settings.effort = value;
    else throw new Error(usage);
  }
  return options;
}
async function packageVersion(ops: AcceptanceOperations): Promise<string> {
  const pkg: unknown = JSON.parse(await ops.packageFile());
  if (
    !pkg ||
    typeof pkg !== "object" ||
    !("version" in pkg) ||
    typeof pkg.version !== "string"
  )
    throw new Error("Invalid package version");
  return pkg.version;
}
function verifyCompletion(
  record: LiveRecord,
  build: BuildResult,
  ops: AcceptanceOperations,
): void {
  if (record.fingerprint !== ops.fingerprint())
    throw new Error("Working tree changed during acceptance");
  if (record.artifact !== ops.artifact(build.root))
    throw new Error("Build artifact changed during acceptance");
  if (record.head !== ops.command("git", ["rev-parse", "HEAD"]))
    throw new Error("HEAD changed during acceptance");
}
export async function runAcceptance(
  record: LiveRecord,
  state: { build?: BuildResult },
  args: string[] = process.argv,
  ops: AcceptanceOperations = operations(),
): Promise<void> {
  const { allowDirty, settings } = liveOptions(args);
  record.model = settings.model ?? "default";
  record.effort = settings.effort;
  record.head = ops.command("git", ["rev-parse", "HEAD"]);
  record.tree = ops.command("git", ["rev-parse", "HEAD^{tree}"]);
  const dirty = Boolean(
    ops.command("git", ["status", "--porcelain", "--untracked-files=normal"]),
  );
  record.dirty = allowDirty || dirty;
  if (dirty && !allowDirty)
    throw new Error(
      "Live acceptance requires a clean working tree (use --allow-dirty for development)",
    );
  record.fingerprint = ops.fingerprint();
  record.version = await packageVersion(ops);
  record.codex = ops.command("codex", ["--version"]);
  ops.command("codex", ["login", "status"]);
  ops.command("tmux", ["-V"]);
  state.build = await ops.build();
  record.artifact = state.build.artifact;
  record.node = state.build.node;
  record.npm = state.build.npm;
  record.platform = state.build.platform;
  record.arch = state.build.arch;
  // A clean record only authorizes a release made with the tag check's toolchain.
  if (!record.dirty) requireReleaseToolchain(state.build, ops.pinned());
  if (record.fingerprint !== ops.fingerprint())
    throw new Error("Working tree changed during build");
  process.env.THC_LIVE_SYNTHETIC_TOKEN = "123:synthetic";
  const { acceptance } = await ops.scenario(state.build.root);
  verifyCompletion(record, state.build, ops);
  for (const adapter of codexModes) {
    await acceptance(adapter, state.build.root, settings);
    record.adapters[adapter] = "passed";
  }
  verifyCompletion(record, state.build, ops);
  record.result = "passed";
}
export async function runLive(
  args: string[] = process.argv,
  ops: AcceptanceOperations = operations(),
): Promise<boolean> {
  const selected = liveHarness(args);
  if (selected.harness === "agy-tmux") {
    if (selected.offline || selected.args.length !== 2) throw new Error(usage);
    await runAgyTmuxLive();
    return true;
  }
  if (selected.harness === "agy") {
    try {
      if (selected.offline) runAgyAcceptance(args);
      else await runAgyRealAcceptance(args);
      return true;
    } catch (error) {
      console.error(
        `Agy ACP acceptance failed: ${error instanceof Error ? error.message : "unknown error"}`,
      );
      return false;
    }
  }
  if (selected.offline) throw new Error(usage);
  return runCodexLive(selected.args, ops);
}

async function runCodexLive(
  args: string[],
  ops: AcceptanceOperations,
): Promise<boolean> {
  const record = newRecord(),
    state: { build?: BuildResult } = {};
  await mkdir(".quality", { recursive: true });
  await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`, {
    mode: 0o600,
  });
  let passed = false;
  try {
    await runAcceptance(record, state, args, ops);
    passed = true;
  } catch (error) {
    console.error(
      `Live acceptance failed: ${error instanceof Error ? error.message : "unknown error"}`,
    );
  } finally {
    if (state.build)
      await rm(state.build.root, { recursive: true, force: true });
    await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`, {
      mode: 0o600,
    });
  }
  return passed;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = (await runLive()) ? 0 : 1;
