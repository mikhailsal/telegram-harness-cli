import type { HarnessSettings } from "../contract.ts";
import type { PaneIdentity, TmuxLaunch, TmuxRunner } from "../tmux-runner.ts";

interface CodexLaunchOptions {
  codexHome: string;
  executable: string;
  sandbox: string;
  settings?: HarnessSettings;
}

export function codexLaunch(
  options: CodexLaunchOptions,
  cwd: string,
  originator: string,
  threadId?: string,
): TmuxLaunch {
  return {
    cwd,
    session: "codex",
    // Session-restoring tmux plugins would copy the user's sessions here.
    ignoreUserConfig: true,
    sessionEnv: {
      CODEX_HOME: options.codexHome,
      CODEX_INTERNAL_ORIGINATOR_OVERRIDE: originator,
    },
    argv: [
      options.executable,
      "--no-daemon",
      "-c",
      "check_for_update_on_startup=false",
      "-a",
      "never",
      "-s",
      options.sandbox,
      ...settingsArguments(options.settings ?? {}),
      ...(threadId ? ["resume", threadId] : []),
    ],
  };
}

export async function startPane(
  runner: TmuxRunner,
  launch: TmuxLaunch,
): Promise<PaneIdentity> {
  try {
    return await runner.start(launch);
  } catch (error) {
    // Nothing else uses this server; a failed start must not leave Codex behind.
    await runner.run("kill-server").catch(() => undefined);
    throw error;
  }
}

/** A JSON string is also a valid TOML string. */
function settingsArguments(settings: HarnessSettings): string[] {
  return [
    ...(settings.model
      ? ["-c", `model=${JSON.stringify(settings.model)}`]
      : []),
    ...(settings.effort
      ? ["-c", `model_reasoning_effort=${JSON.stringify(settings.effort)}`]
      : []),
  ];
}
