import type { HarnessSettings } from "../contract.ts";
import type { TmuxLaunch } from "../tmux-runner.ts";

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
    ],
  };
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
