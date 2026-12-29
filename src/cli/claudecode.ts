import {
  claudeAuthCommand,
  claudeExecutable,
  type Config,
} from "../core/config.js";
import {
  claudeCodeInstallUrl,
  claudeCodeLogin,
  claudeCodeVersion,
  claudeSdkAvailable,
  minimumClaudeCodeVersion,
  supportsClaudeCode,
} from "../harnesses/claudecode.js";
import type { CliDependencies } from "./context.js";
import { CliError } from "./errors.js";

export async function diagnoseClaudeCode(
  config: Config,
  directory: string,
  deps: CliDependencies,
) {
  const version = await claudeCodeVersion(
    config,
    directory,
    deps.env,
    deps.exec,
  );
  const supported = version !== undefined && supportsClaudeCode(version);
  return {
    harness: "claudecode",
    executable: claudeExecutable(config),
    version: {
      version: version ?? null,
      required: `>=${minimumClaudeCodeVersion}`,
      supported,
    },
    claudeSdk: (await claudeSdkAvailable()) ? "ok" : "unavailable",
    claudeLogin: supported
      ? await claudeCodeLogin(config, directory, deps.env, deps.exec)
      : "unavailable",
    claudeLoginScope: "cli" as const,
    claudeSandbox: config.sandbox,
  };
}

export async function verifyClaudeCode(
  config: Config,
  directory: string,
  deps: CliDependencies,
): Promise<void> {
  const checks = await diagnoseClaudeCode(config, directory, deps);
  if (!checks.version.supported)
    throw new CliError(
      "E_DEPENDENCY",
      `Claude Code executable ${checks.executable}: ${checks.version.version ?? "unavailable"} (requires ${minimumClaudeCodeVersion} or later)`,
      `Run claude update as the bridge user, or install a newer Claude Code: ${claudeCodeInstallUrl}`,
      4,
    );
  if (checks.claudeSdk !== "ok")
    throw new CliError(
      "E_DEPENDENCY",
      "Claude Agent SDK is unavailable",
      "Reinstall telegram-harness-cli and run thc doctor",
      4,
    );
  if (checks.claudeLogin !== "ok")
    throw new CliError(
      "E_DEPENDENCY",
      `Claude Code CLI authentication check: ${checks.claudeLogin}`,
      `As the bridge user, run ${claudeAuthCommand(config, "login")}, then ${claudeAuthCommand(config, "status")}`,
      4,
    );
}
