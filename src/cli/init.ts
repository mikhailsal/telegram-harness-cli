import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { writeAgentInstructions } from "./skill.js";
import { verifyAgy } from "./agy.js";
import { verifyClaudeCode } from "./claudecode.js";
import { offerFreehandTrust, verifyFreehand } from "./freehand.js";
import { respondWithPrivateIds } from "./identity.js";
import { configSchema, loadConfig, resolveToken } from "../core/config.js";
import type { CliDependencies } from "./context.js";
import type { Arguments } from "./arguments.js";
import { allowedFlags, flag } from "./arguments.js";
import { CliError } from "./errors.js";
import { exists } from "./paths.js";
import { packageVersion } from "./package-version.js";
import { install, prepareInstall, registerFolder } from "./install.js";
import {
  interactiveToken,
  persistToken,
  requiredInput,
  verifyCodex,
} from "./onboarding.js";
import { withBotBinding } from "./bot-binding.js";
import { withSetupLock } from "./setup-lock.js";
import { switchHarness } from "./harness-switch.js";
import {
  initOutput,
  type FirstAnswerResult,
  reportExistingBridge,
  reportFirstAnswer,
  waitForFirstAnswer,
} from "./first-answer.js";
import {
  assertUserServiceAvailable,
  configureUnit,
  isRunning,
  isStopping,
  warnIfLingerDisabled,
} from "./service-unit.js";
import {
  alreadyRunning,
  assertSettingsMatch,
  changesHarness,
  chooseHarness,
  configuredDirectory,
  installedTarget,
  loadPriorConfig,
  markFirstRun,
  onboardingFor,
  requestedAgyMode,
  requestedHarness,
  switchedConfig,
  type Onboarding,
} from "./init-options.js";

async function ignoreState(directory: string): Promise<void> {
  const path = join(directory, ".gitignore");
  const prior = (await exists(path)) ? await readFile(path, "utf8") : "";
  if (
    prior
      .split(/\r?\n/)
      .some((line) => line.trim() === ".thc/" || line.trim() === ".thc")
  )
    return;
  await writeFile(
    path,
    `${prior}${prior && !prior.endsWith("\n") ? "\n" : ""}.thc/\n`,
  );
}
async function tokenValue(
  token: Parameters<typeof resolveToken>[0],
  directory: string,
  deps: CliDependencies,
): Promise<string> {
  try {
    return await resolveToken(token, directory, deps.env);
  } catch {
    throw new CliError(
      "E_CONFIG",
      "Token file or environment variable is missing or invalid",
      "thc init --help",
      3,
    );
  }
}
async function userIdInput(
  value: string | undefined,
  token: string,
  deps: CliDependencies,
): Promise<string> {
  if (value || !deps.isTTY) return requiredInput(value, "user-id", deps);
  const controller = new AbortController();
  const polling = respondWithPrivateIds(token, controller.signal).catch(() => {
    if (!controller.signal.aborted)
      deps.stderr("Unable to poll Telegram for your ID; enter it manually.\n");
  });
  try {
    deps.stderr(
      "Send a private message to your bot; it will reply with your numeric user ID. Enter that ID here to authorize it.\n",
    );
    return await requiredInput(
      undefined,
      "user-id",
      deps,
      "Your Telegram user ID: ",
    );
  } finally {
    controller.abort();
    await polling;
  }
}
async function configForInit(
  args: Arguments,
  deps: CliDependencies,
  directory: string,
  token: string,
  secret: string,
) {
  const userId = Number(await userIdInput(flag(args, "user-id"), secret, deps));
  const sandbox = await requiredInput(
    flag(args, "sandbox"),
    "sandbox",
    deps,
    "Sandbox (read-only, workspace-write, or danger-full-access): ",
  );
  const harness = await chooseHarness(requestedHarness(args), directory, deps);
  const agyMode = requestedAgyMode(args, harness);
  const parsed = configSchema.safeParse({
    token: { file: token },
    allowlist: [userId],
    sandbox,
    harness,
    ...(agyMode ? { agy: { adapter: agyMode } } : {}),
  });
  if (!parsed.success)
    throw new CliError(
      "E_CONFIG",
      parsed.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; "),
      "thc init --help",
      3,
    );
  return parsed.data;
}
// systemd's default stop timeout; the unit thc writes does not change it.
const STOP_WAIT =
  "systemd waits up to 90 s by default for the service's processes to exit.";
async function enableService(
  unit: string,
  directory: string,
  config: Awaited<ReturnType<typeof loadConfig>>,
  deps: CliDependencies,
  restart: boolean,
  onboarding: Onboarding,
  json: boolean,
  requireFirstAnswer: boolean,
): Promise<FirstAnswerResult | undefined> {
  if (!restart && (await isRunning(directory, deps))) return;
  if (restart) {
    deps.stderr(`Stopping the bridge service. ${STOP_WAIT}\n`);
    await deps.exec("systemctl", ["--user", "stop", unit], { env: deps.env });
  } else if (await isStopping(directory, deps))
    deps.stderr(`The bridge service is still stopping. ${STOP_WAIT}\n`);
  const start = new Date(deps.now()).toISOString();
  const firstRun = markFirstRun(
    directory,
    onboarding,
    start,
    requireFirstAnswer,
  );
  await deps.exec("systemctl", ["--user", "daemon-reload"], { env: deps.env });
  await deps.exec("systemctl", ["--user", "enable", "--now", unit], {
    env: deps.env,
  });
  if (firstRun) return waitForFirstAnswer(directory, config, start, deps, json);
}
async function writeInstalledState(
  directory: string,
  version: string,
  config: Awaited<ReturnType<typeof loadConfig>>,
  args: Arguments,
  deps: CliDependencies,
  existing: boolean,
): Promise<FirstAnswerResult | undefined> {
  const configPath = join(directory, ".thc", "config.json");
  await mkdir(join(directory, ".thc"), { recursive: true, mode: 0o700 });
  if (!(await exists(configPath)))
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
  await ignoreState(directory);
  await writeAgentInstructions(
    directory,
    deps.packageRoot,
    args.flags.has("force"),
  );
  await registerFolder(deps.home, directory, version);
  const unit = await configureUnit(
    deps.home,
    directory,
    version,
    deps.env.PATH,
  );
  if (!args.flags.has("no-start"))
    return enableService(
      unit,
      directory,
      config,
      deps,
      args.flags.has("update") || Boolean(flag(args, "to")),
      await onboardingFor(deps.home, version, existing),
      args.flags.has("json"),
      args.flags.has("require-first-answer"),
    );
}
export async function init(
  args: Arguments,
  deps: CliDependencies,
): Promise<void> {
  allowedFlags(args, [
    "token-file",
    "user-id",
    "sandbox",
    "harness",
    "agy-adapter",
    "yes",
    "no-start",
    "update",
    "to",
    "force",
    "require-first-answer",
    "trust-folder",
  ]);
  if (args.positionals.length)
    throw new CliError(
      "E_USAGE",
      "init does not accept positional arguments",
      "thc init --help",
      2,
    );
  if (args.flags.has("no-start") && args.flags.has("require-first-answer"))
    throw new CliError(
      "E_USAGE",
      "--require-first-answer cannot be used with --no-start",
      "thc init --help",
      2,
    );
  requestedHarness(args);
  const requested = resolve(flag(args, "dir") ?? deps.cwd);
  // A project folder that does not exist yet is created, as it always was.
  await mkdir(requested, { recursive: true });
  const directory = await realpath(requested);
  await withSetupLock(deps.home, `project:${directory}`, async () =>
    initialize(args, deps, await configuredDirectory(directory)),
  );
}
async function initialize(
  args: Arguments,
  deps: CliDependencies,
  directory: string,
): Promise<void> {
  const prior = await loadPriorConfig(args, directory);
  const switching = changesHarness(args, prior);
  if (prior) assertSettingsMatch(args, prior, directory, switching);
  if (
    prior &&
    !switching &&
    (await alreadyRunning(args, directory, deps, isRunning))
  ) {
    await offerFreehandTrust(args, prior, directory, deps);
    reportExistingBridge(args, deps, directory);
    return;
  }
  if (!args.flags.has("no-start"))
    await assertUserServiceAvailable(directory, deps);
  const credentials = await initCredentials(args, deps, directory, prior);
  await withBotBinding(
    deps.home,
    directory,
    credentials.secret,
    deps.env,
    async () => {
      await completeInit(args, deps, directory, prior, credentials);
    },
  );
}
interface InitCredentials {
  secret: string;
  tokenPath?: string;
  interactive?: { path: string; token: string };
}
async function initCredentials(
  args: Arguments,
  deps: CliDependencies,
  directory: string,
  prior: Awaited<ReturnType<typeof loadConfig>> | undefined,
): Promise<InitCredentials> {
  if (prior) return { secret: await tokenValue(prior.token, directory, deps) };
  const provided = flag(args, "token-file");
  if (!provided && deps.isTTY) {
    const interactive = await interactiveToken(directory, deps);
    return {
      secret: interactive.token,
      tokenPath: interactive.path,
      interactive,
    };
  }
  const tokenPath = resolve(await requiredInput(provided, "token-file", deps));
  return {
    tokenPath,
    secret: await tokenValue({ file: tokenPath }, directory, deps),
  };
}
function verifyHarnessForInit(
  directory: string,
  config: Awaited<ReturnType<typeof loadConfig>>,
  deps: CliDependencies,
): Promise<void> {
  if (config.harness === "agy") return verifyAgy(config, directory, deps);
  if (config.harness === "claudecode")
    return verifyClaudeCode(config, directory, deps);
  if (config.harness === "freehand")
    return verifyFreehand(config, directory, deps);
  return verifyCodex(directory, config, deps);
}

async function installForInit(
  args: Arguments,
  deps: CliDependencies,
  directory: string,
  config: Awaited<ReturnType<typeof loadConfig>>,
  prior: Awaited<ReturnType<typeof loadConfig>> | undefined,
): Promise<string> {
  const switching = changesHarness(args, prior);
  const installer = switching ? prepareInstall : install;
  const version = await installer(
    {
      directory,
      home: deps.home,
      packageRoot: deps.packageRoot,
      exec: deps.exec,
      requiredHarnesses: [
        config.harness,
        ...(prior ? [prior.harness] : []),
        // Older builds reject this key even when another harness is active.
        ...(config.claudecode ? (["claudecode"] as const) : []),
        ...(config.freehand ? (["freehand"] as const) : []),
      ],
      // A switch pins the build before replacing the project configuration.
      requireAgyTmux: [prior, config].some(
        (value) => value?.agy.adapter === "tmux",
      ),
      requireCurrentSchema: args.flags.has("require-first-answer"),
    },
    await packageVersion(deps.packageRoot),
    await installedTarget(args, directory, prior !== undefined),
  );
  if (switching && prior)
    await switchHarness(directory, prior, config, version, deps);
  return version;
}

async function completeInit(
  args: Arguments,
  deps: CliDependencies,
  directory: string,
  prior: Awaited<ReturnType<typeof loadConfig>> | undefined,
  credentials: InitCredentials,
): Promise<void> {
  const { tokenPath, secret, interactive } = credentials;
  const existing = prior !== undefined;
  const config =
    switchedConfig(args, prior) ??
    prior ??
    (await configForInit(args, deps, directory, tokenPath ?? "", secret));
  await verifyHarnessForInit(directory, config, deps);
  await offerFreehandTrust(args, config, directory, deps);
  if (!args.flags.has("no-start")) await warnIfLingerDisabled(directory, deps);
  const version = await installForInit(args, deps, directory, config, prior);
  if (interactive) await persistToken(interactive.path, interactive.token);
  const firstAnswer = await writeInstalledState(
    directory,
    version,
    config,
    args,
    deps,
    existing,
  );
  const json = args.flags.has("json");
  initOutput(deps, json, `Initialized ${directory} with thc ${version}.\n`);
  if (config.harness === "agy")
    initOutput(deps, json, "Network: open (agy).\n");
  reportFirstAnswer(args, deps, directory, version, firstAnswer);
}
