import { execFile } from "node:child_process";
import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  isMissingFile,
  readObject,
  replaceObject,
} from "../adapters/freehand/files.js";
import {
  freehandExecutable,
  withoutBotToken,
  type Config,
} from "../core/config.js";
import { withFileLock } from "../core/lock.js";

export const freehandInstallUrl = "https://github.com/microsoft/FreeHand";
export const minimumFreehandVersion = "0.1.6";

export type FreehandCommand = (
  executable: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number },
) => Promise<{ stdout: string; stderr: string }>;
/** Where and how to run a Freehand command for one project folder. */
export interface FreehandProbe {
  config: Config;
  directory: string;
  env: NodeJS.ProcessEnv;
  exec?: FreehandCommand;
}

function run(probe: FreehandProbe, executable: string, args: string[]) {
  const { config, directory, env, exec = promisify(execFile) } = probe;
  return exec(executable, args, {
    cwd: directory,
    env: withoutBotToken(config.token, env),
    timeout: 10_000,
  });
}

export async function freehandVersion(
  probe: FreehandProbe,
): Promise<string | undefined> {
  try {
    const executable = freehandExecutable(probe.config);
    const { stdout } = await run(probe, executable, ["--version"]);
    return /^freehand (\d+\.\d+\.\d+)/mu.exec(stdout)?.[1];
  } catch {
    return undefined;
  }
}

export function supportsFreehand(version: string): boolean {
  return (
    version.localeCompare(minimumFreehandVersion, "en", { numeric: true }) >= 0
  );
}

/** The output names the account, so only the exit code is used. */
export async function freehandLogin(
  probe: FreehandProbe,
): Promise<"ok" | "sign-in required" | "unavailable"> {
  try {
    await run(probe, freehandExecutable(probe.config), ["status"]);
    return "ok";
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === 1
      ? "sign-in required"
      : "unavailable";
  }
}

const trustSchema = z.object({
  projects: z.record(z.string(), z.unknown()).optional().catch(undefined),
});

// Freehand saves one answer per repository, or per folder outside of one.
async function trustKey(probe: FreehandProbe): Promise<string> {
  const args = ["-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"];
  try {
    const root = (await run(probe, "git", args)).stdout.trim();
    if (root) return root;
  } catch {
    // Not a repository.
  }
  return realpath(probe.directory);
}

/** Without trust Freehand ignores AGENTS.md and the project's skills. */
export async function freehandTrust(
  probe: FreehandProbe,
  home: string,
): Promise<"trusted" | "untrusted" | "not trusted yet" | "unreadable"> {
  try {
    const { projects } = trustSchema.parse(
      await readObject(join(home, "config.json")),
    );
    const level = projects?.[await trustKey(probe)];
    return level === "trusted" || level === "untrusted"
      ? level
      : "not trusted yet";
  } catch (error) {
    return isMissingFile(error) ? "not trusted yet" : "unreadable";
  }
}

/** Saves the answer where Freehand keeps it, under the lock Freehand uses. */
export async function saveFreehandTrust(
  probe: FreehandProbe,
  home: string,
  trusted: boolean,
): Promise<void> {
  const key = await trustKey(probe);
  const path = join(home, "config.json");
  await withFileLock(join(home, "config.lock"), async () => {
    const settings = await readObject(path).catch(async (error: unknown) => {
      if (!isMissingFile(error)) throw error;
      await writeFile(path, "{}\n", { flag: "wx", mode: 0o600 });
      return {};
    });
    const { projects } = trustSchema.parse(settings);
    await replaceObject(path, {
      ...settings,
      projects: { ...projects, [key]: trusted ? "trusted" : "untrusted" },
    });
  });
}
