import { join } from "node:path";
import { ClaudeProcessCleanupError } from "../adapters/claudecode/index.js";
import {
  claudeAuthCommand,
  claudeExecutable,
  readRawConfig,
  type Config,
} from "../core/config.js";
import { acquireDirectoryLock } from "../core/lock.js";
import {
  claudeCodeInstallUrl,
  claudeCodeLogin,
  claudeCodeVersion,
  claudeSdkAvailable,
  recoverClaudeOwner,
  supportsClaudeCode,
  supportedClaudeCodeVersion,
} from "../harnesses/claudecode.js";
import { Store } from "../store/index.js";
import type { CliDependencies } from "./context.js";
import { CliError } from "./errors.js";
import { exists } from "./paths.js";

export async function recoverClaudeAfterStop(directory: string): Promise<void> {
  const config = await readRawConfig(directory).catch(() => undefined);
  if (
    !config ||
    typeof config !== "object" ||
    !("harness" in config) ||
    config.harness !== "claudecode"
  )
    return;
  const path = join(directory, ".thc", "store.db");
  if (!(await exists(path))) return;
  const lease = await acquireDirectoryLock(directory);
  try {
    const store = new Store(path, true);
    try {
      await recoverClaudeOwner(store, directory);
    } finally {
      store.close();
    }
  } catch (error) {
    throw new CliError(
      "E_DEPENDENCY",
      error instanceof ClaudeProcessCleanupError
        ? error.message
        : "Could not verify that the previous Claude Code worker stopped",
      "thc doctor",
      4,
    );
  } finally {
    await lease.release();
  }
}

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
      required: supportedClaudeCodeVersion,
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
      `Claude Code executable ${checks.executable}: ${checks.version.version ?? "unavailable"} (requires ${supportedClaudeCodeVersion})`,
      `Select the supported Claude Code version for the bridge user: ${claudeCodeInstallUrl}`,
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
