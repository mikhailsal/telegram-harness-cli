import { spawnSync } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

async function scratchHome(): Promise<string> {
  const root = process.env.THC_AGY_TMUX_LIVE_DIR;
  if (!root || !isAbsolute(root) || !isAbsolute(process.env.HOME ?? ""))
    throw new Error(
      "Set THC_AGY_TMUX_LIVE_DIR and HOME to the disposable directories described in docs/testing.md",
    );
  const [directory, home] = await Promise.all([
    realpath(root),
    realpath(homedir()),
  ]);
  if (directory !== root || home !== join(directory, "home"))
    throw new Error(
      "Expected HOME to be the disposable home inside THC_AGY_TMUX_LIVE_DIR",
    );
  await requireScratchWorkspace(directory);
  return home;
}

async function requireScratchWorkspace(directory: string): Promise<void> {
  const workspace = await realpath(join(directory, "workspace"));
  const withinRepo = relative(process.cwd(), directory);
  if (
    workspace !== join(directory, "workspace") ||
    (!withinRepo.startsWith("..") && !isAbsolute(withinRepo))
  )
    throw new Error(
      "Antigravity tmux acceptance requires a scratch workspace outside the repository",
    );
  const state = await lstat(join(workspace, ".thc")).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT")
      throw error;
    return undefined;
  });
  if (state)
    throw new Error(
      "Antigravity tmux acceptance requires a workspace without an existing .thc directory",
    );
}

export async function runAgyTmuxLive(): Promise<void> {
  const home = await scratchHome();
  const result = spawnSync(
    process.execPath,
    [
      join(process.cwd(), "node_modules/vitest/vitest.mjs"),
      "run",
      "--root",
      join(process.cwd(), "tests/live"),
      "live-agy-tmux.test.ts",
    ],
    {
      stdio: "inherit",
      timeout: 240_000,
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_DATA_HOME: join(home, ".local/share"),
        XDG_CACHE_HOME: join(home, ".cache"),
      },
    },
  );
  if (result.error || result.status !== 0)
    throw new Error("Isolated Antigravity tmux acceptance failed", {
      cause: result.error,
    });
}
