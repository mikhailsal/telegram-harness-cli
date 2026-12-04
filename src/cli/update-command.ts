import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../core/config.js";
import { isNewerVersion, latestGithubRelease } from "../core/update.js";
import { allowedFlags, type Arguments } from "./arguments.js";
import type { CliDependencies } from "./context.js";
import { CliError, usage } from "./errors.js";

const installerRoot =
  "https://raw.githubusercontent.com/mikhailsal/telegram-harness-cli";

async function availableRelease(): Promise<string> {
  const latest = await latestGithubRelease().catch(() => undefined);
  if (!latest)
    throw new CliError(
      "E_DEPENDENCY",
      "Could not find an installable release on GitHub",
      "Check GitHub connectivity and retry thc update",
      4,
    );
  if (!latest.hasArchive)
    throw new CliError(
      "E_DEPENDENCY",
      `GitHub release v${latest.version} has no verified installation archive`,
      "Retry thc update once a packaged GitHub release is available",
      4,
    );
  return latest.version;
}

async function runInstaller(
  latest: string,
  directory: string,
  options: string[],
  deps: CliDependencies,
): Promise<void> {
  const scratch = await mkdtemp(join(tmpdir(), "thc-update-"));
  const script = join(scratch, "install.sh");
  let startedSetup = false;
  try {
    await deps.exec(
      "curl",
      [
        "-fsSL",
        "--max-time",
        "30",
        "-o",
        script,
        `${installerRoot}/v${latest}/install.sh`,
      ],
      { env: deps.env },
    );
    const json = options.includes("--json");
    startedSetup = true;
    const result = await deps.exec(
      "bash",
      [script, "--release", latest, "--update", ...options],
      {
        cwd: directory,
        env: json ? { ...deps.env, THC_INSTALL_NO_TTY: "1" } : deps.env,
        inherit: !json,
      },
    );
    if (result.stderr) deps.stderr(result.stderr);
    if (result.stdout) deps.stdout(result.stdout);
  } catch {
    const error = new CliError(
      "E_DEPENDENCY",
      startedSetup
        ? `Could not complete the update to ${latest}`
        : `Could not download the GitHub installer for ${latest}`,
      startedSetup
        ? "Run thc --version and thc status in this project before retrying thc update"
        : "Check GitHub connectivity and retry thc update",
      4,
    );
    if (startedSetup) error.info.side_effects = "unknown";
    throw error;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function updateCommand(
  args: Arguments,
  deps: CliDependencies,
  directory: string,
): Promise<void> {
  allowedFlags(args, ["no-start"]);
  if (args.positionals.length)
    throw usage("update does not accept positional arguments");
  const current = (
    await readFile(join(directory, ".thc", "version"), "utf8")
  ).trim();
  const latest = await availableRelease();
  const json = args.flags.has("json");
  if (!isNewerVersion(latest, current)) {
    deps.stdout(
      json
        ? `${JSON.stringify({ version: current, updated: false })}\n`
        : `thc ${current} is up to date.\n`,
    );
    return;
  }
  const config = await loadConfig(directory);
  await runInstaller(
    latest,
    directory,
    [
      "--harness",
      config.harness,
      ...(args.flags.has("no-start") ? ["--no-start"] : []),
      ...(json ? ["--json"] : []),
    ],
    deps,
  );
}
