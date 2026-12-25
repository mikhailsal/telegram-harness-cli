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
  type FreehandProbe,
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
  const home = freehandHome(deps.env, directory, deps.home);
  const trust = await freehandTrust(probe, home);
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

async function trustState(
  probe: FreehandProbe,
  home: string,
): Promise<"trusted" | "untrusted" | "not trusted yet"> {
  const state = await freehandTrust(probe, home);
  if (state !== "unreadable") return state;
  throw new CliError(
    "E_CONFIG",
    `Freehand settings in ${home} cannot be read`,
    `Run ${freehandExecutable(probe.config)} here and fix the error it shows`,
    3,
  );
}

/** Only a clear yes gives trust: a typo or another language must not. */
function consents(reply: string): boolean {
  return /^(?:y|yes|д|да)?$/iu.test(reply.trim());
}

/** No answer without a terminal; an earlier "no" stands until the flag changes it. */
async function trustAnswer(
  requested: boolean,
  state: "untrusted" | "not trusted yet",
  deps: CliDependencies,
  ask: (label: string) => Promise<string>,
): Promise<boolean | undefined> {
  if (requested) return true;
  if (!deps.isTTY || state === "untrusted") return;
  return consents(await ask(trustQuestion));
}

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
  const home = freehandHome(deps.env, directory, deps.home);
  const probe = { config, directory, env: deps.env, exec: deps.exec };
  const state = await trustState(probe, home);
  if (state === "trusted") return;
  const trusted = await trustAnswer(requested, state, deps, ask);
  if (trusted !== undefined) await saveFreehandTrust(probe, home, trusted);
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
