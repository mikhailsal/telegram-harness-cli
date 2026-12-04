import { existsSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { withSetupLock } from "./setup-lock.js";

/** Set to `1` to leave shell startup files unchanged during installation. */
export const PATH_SETUP_OPT_OUT = "THC_NO_PATH_SETUP";

const MARKER_START = "# >>> telegram-harness-cli PATH >>>";
const MARKER_END = "# <<< telegram-harness-cli PATH <<<";
const PATH_SNIPPET =
  'case ":$PATH:" in\n  *":$HOME/.local/bin:"*) ;;\n  *) export PATH="${PATH:+$PATH:}$HOME/.local/bin" ;;\nesac';

export type ShellPathStatus =
  | "added"
  | "present"
  | "active"
  | "disabled"
  | "headless"
  | "unsupported"
  | "unwritable";

export interface ShellPathResult {
  status: ShellPathStatus;
  profiles?: readonly string[];
}

export interface ShellPathOptions {
  /** The home directory whose startup file is updated. */
  home: string;
  /** The user's login shell. Defaults to `env.SHELL`. */
  shell?: string;
  env?: NodeJS.ProcessEnv;
  /** Whether the installer is running with a user-facing terminal. */
  interactive: boolean;
}

function profilesFor(
  home: string,
  shell: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
): string[] | undefined {
  const name = basename(shell ?? "").replace(/^-+/, "");
  if (name === "bash") {
    const login = [".bash_profile", ".bash_login", ".profile"].find((file) =>
      existsSync(join(home, file)),
    );
    return [join(home, ".bashrc"), join(home, login ?? ".bash_profile")];
  }
  if (name === "zsh") {
    const zdotdir = env?.ZDOTDIR;
    return [join(zdotdir && isAbsolute(zdotdir) ? zdotdir : home, ".zshrc")];
  }
  if (name === "sh") return [join(home, ".profile")];
  return undefined;
}

function hasLocalBinSetup(profile: string, home: string): boolean {
  if (profile.includes(MARKER_START)) return true;
  const escapedHome = home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const localBin = `(?:\\$(?:HOME|\\{HOME\\})|~|${escapedHome})/\\.local/bin`;
  // Match the directory as a complete colon-delimited PATH entry. In
  // particular, `$HOME/.local/bin-old` must not suppress the managed setup.
  return new RegExp(
    `(?:^|\\n)\\s*(?:export\\s+)?PATH\\s*=\\s*(?:[^:\\n]*:)*["']?${localBin}(?=[:"';)]|[ \\t]*(?:\\r?\\n|$))`,
  ).test(profile);
}

function pathSnippet(profile: string): string {
  // The login profile may source .bashrc before adding ~/.local/bin itself.
  const body =
    basename(profile) === ".bashrc"
      ? `if ! shopt -q login_shell; then\n${PATH_SNIPPET}\nfi`
      : PATH_SNIPPET;
  return `${MARKER_START}\n${body}\n${MARKER_END}\n`;
}

async function appendLocalBin(profile: string, home: string): Promise<boolean> {
  let prior = "";
  try {
    prior = await readFile(profile, "utf8");
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      error.code !== "ENOENT"
    )
      throw error;
  }
  if (hasLocalBinSetup(prior, home)) return false;
  await appendFile(
    profile,
    `${prior && !prior.endsWith("\n") ? "\n" : ""}${pathSnippet(profile)}`,
    { mode: 0o600 },
  );
  return true;
}

/**
 * Persist the managed command directory in the user's interactive shell.
 *
 * This never sources a profile or runs profile contents. Failure to read or
 * append a profile is intentionally non-fatal so an installer can still
 * explain the one-time activation command.
 */
export async function persistLocalBinPath(
  options: ShellPathOptions,
): Promise<ShellPathResult> {
  if (options.env?.[PATH_SETUP_OPT_OUT] === "1") return { status: "disabled" };
  if (!options.interactive) return { status: "headless" };
  const localBin = join(options.home, ".local", "bin");
  if (options.env?.PATH?.split(":").includes(localBin))
    return { status: "active" };

  try {
    return await withSetupLock(options.home, "shell-path", async () => {
      const profiles = profilesFor(
        options.home,
        options.shell ?? options.env?.SHELL,
        options.env,
      );
      if (!profiles) return { status: "unsupported" };
      let added = false;
      for (const profile of profiles) {
        try {
          if (await appendLocalBin(profile, options.home)) added = true;
        } catch {
          return { status: "unwritable", profiles };
        }
      }
      return { status: added ? "added" : "present", profiles };
    });
  } catch {
    const profiles = profilesFor(
      options.home,
      options.shell ?? options.env?.SHELL,
      options.env,
    );
    return profiles
      ? { status: "unwritable", profiles }
      : { status: "unsupported" };
  }
}
