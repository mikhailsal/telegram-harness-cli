import type { Config } from "../core/config.js";
import {
  agyInstallUrl,
  agySafety,
  agySettingsPath,
  probeAgyAcp,
  readAgySettings,
} from "../harnesses/agy.js";
import type { CliDependencies } from "./context.js";
import { CliError } from "./errors.js";

const testedVersion = "1.5.20";

export async function programVersion(
  executable: string,
  directory: string,
  deps: CliDependencies,
  omitEnv?: string,
): Promise<string | undefined> {
  const env = Object.fromEntries(
    Object.entries(deps.env).filter(([name]) => name !== omitEnv),
  );
  try {
    const result = await deps.exec(executable, ["--version"], {
      cwd: directory,
      env,
      timeout: 5000,
    });
    return result.stdout.trim() || result.stderr.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function policy(
  config: Config,
  directory: string,
  deps: CliDependencies,
) {
  const settings = await readAgySettings(agySettingsPath(deps.home));
  return { settings, safety: agySafety(config, directory, settings) };
}

function tokenEnv(config: Config): string | undefined {
  return "env" in config.token ? config.token.env : undefined;
}

async function initializeAcp(
  config: Config,
  directory: string,
  deps: CliDependencies,
  args: readonly string[],
): Promise<void> {
  const omit = tokenEnv(config);
  const execute = deps.probeAgy ?? probeAgyAcp;
  await execute({
    executable: config.agy.executable,
    directory,
    env: deps.env,
    args,
    ...(omit ? { botTokenEnv: omit } : {}),
  });
}

export async function verifyAgy(
  config: Config,
  directory: string,
  deps: CliDependencies,
): Promise<void> {
  if (
    !(await programVersion(
      config.agy.executable,
      directory,
      deps,
      tokenEnv(config),
    ))
  )
    throw new CliError(
      "E_DEPENDENCY",
      "Antigravity CLI is unavailable",
      agyInstallUrl,
      4,
    );
  let args: readonly string[];
  try {
    args = (await policy(config, directory, deps)).safety.args;
  } catch (error) {
    throw new CliError(
      "E_CONFIG",
      error instanceof Error
        ? error.message
        : "Could not check Antigravity settings",
      "Check the default agy settings.json and select a supported sandbox",
      3,
    );
  }
  try {
    await initializeAcp(config, directory, deps, args);
  } catch (error) {
    if (error instanceof Error && /auth|login/i.test(error.message))
      throw new CliError(
        "E_DEPENDENCY",
        "Antigravity sign-in is required",
        "agy acp --login",
        4,
      );
    throw new CliError(
      "E_DEPENDENCY",
      "Antigravity ACP initialize failed",
      "thc doctor",
      4,
    );
  }
}

export async function diagnoseAgy(
  config: Config,
  directory: string,
  deps: CliDependencies,
): Promise<Record<string, unknown>> {
  const raw = await programVersion(
    config.agy.executable,
    directory,
    deps,
    tokenEnv(config),
  );
  const version = raw?.match(/\b\d+\.\d+\.\d+\b/)?.[0] ?? null;
  const checks: Record<string, unknown> = {
    agy: raw !== undefined,
    version: {
      version,
      fixture: testedVersion,
      matches: version === null ? null : version === testedVersion,
    },
    network: "open (agy)",
    acp: "unavailable",
  };
  try {
    const settings = await readAgySettings(agySettingsPath(deps.home));
    checks.toolPermission = settings.toolPermission ?? "default";
    const safety = agySafety(config, directory, settings);
    checks.agySandbox = "supported";
    if (raw) await initializeAcp(config, directory, deps, safety.args);
    if (raw) checks.acp = "ok";
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown failure";
    if (checks.agySandbox === "supported") {
      checks.acp = /auth|login/i.test(message)
        ? "sign-in required: agy acp --login"
        : "initialize failed";
    } else checks.agySandbox = message;
  }
  return checks;
}
