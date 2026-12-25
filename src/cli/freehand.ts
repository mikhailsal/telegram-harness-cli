import { freehandHome } from "../adapters/freehand/files.js";
import {
  freehandExecutable,
  freehandLoginCommand,
  type Config,
} from "../core/config.js";
import { freehandSandboxHint } from "../harnesses/freehand.js";
import {
  freehandInstallUrl,
  freehandLogin,
  freehandTrust,
  freehandVersion,
  minimumFreehandVersion,
  supportsFreehand,
} from "../harnesses/freehand-checks.js";
import type { CliDependencies } from "./context.js";
import { CliError } from "./errors.js";

export async function diagnoseFreehand(
  config: Config,
  directory: string,
  deps: CliDependencies,
) {
  const probe = { config, directory, env: deps.env, exec: deps.exec };
  const version = await freehandVersion(probe);
  const supported = version !== undefined && supportsFreehand(version);
  const trust = await freehandTrust(probe, freehandHome(deps.env, deps.home));
  return {
    harness: "freehand",
    executable: freehandExecutable(config),
    version: {
      version: version ?? null,
      required: `>=${minimumFreehandVersion}`,
      supported,
    },
    freehandLogin: supported ? await freehandLogin(probe) : "unavailable",
    freehandSandbox:
      config.sandbox === "danger-full-access" ? "ok" : freehandSandboxHint,
    freehandTrust: trust,
    ...(trust === "trusted" ? {} : { freehandTrustHint: trustHint(config) }),
  };
}

function trustHint(config: Config): string {
  return `Freehand ignores AGENTS.md and the project skills until you trust this folder. Run ${freehandExecutable(config)} here once, choose to trust the folder, then send /new in Telegram`;
}

export async function verifyFreehand(
  config: Config,
  directory: string,
  deps: CliDependencies,
): Promise<void> {
  if (config.sandbox !== "danger-full-access")
    throw new CliError(
      "E_CONFIG",
      `Freehand does not support the ${config.sandbox} sandbox`,
      freehandSandboxHint,
      3,
    );
  const checks = await diagnoseFreehand(config, directory, deps);
  if (!checks.version.supported)
    throw new CliError(
      "E_DEPENDENCY",
      `Freehand executable ${checks.executable}: ${checks.version.version ?? "unavailable"} (requires ${minimumFreehandVersion} or later)`,
      `Install or update Freehand for the bridge user: ${freehandInstallUrl}`,
      4,
    );
  if (checks.freehandLogin !== "ok")
    throw new CliError(
      "E_DEPENDENCY",
      `Freehand authentication check: ${checks.freehandLogin}`,
      `As the bridge user, run ${freehandLoginCommand(config)}`,
      4,
    );
  if (checks.freehandTrustHint)
    deps.stderr(`Warning: ${checks.freehandTrustHint}.\n`);
}
