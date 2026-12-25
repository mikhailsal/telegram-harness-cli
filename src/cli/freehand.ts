import { freehandHome } from "../adapters/freehand/files.js";
import {
  freehandExecutable,
  freehandLoginCommand,
  type Config,
} from "../core/config.js";
import { freehandSandboxHint } from "../harnesses/freehand.js";
import type { Arguments } from "./arguments.js";
import {
  freehandInstallUrl,
  freehandLogin,
  freehandTrust,
  freehandVersion,
  minimumFreehandVersion,
  saveFreehandTrust,
  supportsFreehand,
} from "../harnesses/freehand-checks.js";
import type { CliDependencies } from "./context.js";
import { CliError, usage } from "./errors.js";
import { prompt } from "./onboarding.js";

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
    ...(trust === "trusted" ? {} : { freehandTrustHint: trustHint }),
  };
}

const trustHint =
  "Freehand ignores AGENTS.md and the project skills until you trust this folder. Run thc init --trust-folder here, then send /new in Telegram";

/** Asks what Freehand itself asks in its terminal, and saves the answer for it. */
export async function offerFreehandTrust(
  args: Arguments,
  config: Config,
  directory: string,
  deps: CliDependencies,
  ask: (label: string) => Promise<string> = prompt,
): Promise<void> {
  const requested = args.flags.has("trust-folder");
  if (config.harness !== "freehand") {
    if (requested) throw usage("--trust-folder works only with Freehand");
    return;
  }
  const home = freehandHome(deps.env, deps.home);
  const probe = { config, directory, env: deps.env, exec: deps.exec };
  const state = await freehandTrust(probe, home);
  if (state === "trusted") return;
  if (state === "unreadable")
    throw new CliError(
      "E_CONFIG",
      `Freehand settings in ${home} cannot be read`,
      `Run ${freehandExecutable(config)} here and fix the error it shows`,
      3,
    );
  // An earlier "no" stands until the flag changes it.
  const asks = !requested && deps.isTTY && state === "not trusted yet";
  const trusted =
    requested || (asks && !/^(n|no)$/iu.test(await ask(trustQuestion)));
  if (trusted || asks) await saveFreehandTrust(probe, home, trusted);
  deps.stderr(
    trusted
      ? "Freehand trusts this folder. Send /new in Telegram if a conversation is already open.\n"
      : `Warning: ${trustHint}.\n`,
  );
}

const trustQuestion =
  "Let Freehand load AGENTS.md and the skills of this project? Say no if you do not trust its files. [Y/n] ";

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
}
