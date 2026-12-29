import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function tmuxRun(scratch: string) {
  return spawnSync(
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
      env: { ...process.env, THC_AGY_TMUX_LIVE_DIR: scratch },
    },
  );
}

/** Uses the normal Antigravity sign-in; only the workspace is disposable. */
export async function runAgyTmuxLive(): Promise<void> {
  const scratch = await realpath(
    await mkdtemp(join(tmpdir(), "thc-live-agy-tmux-")),
  );
  await mkdir(join(scratch, "workspace"));
  const result = tmuxRun(scratch);
  if (result.error || result.status !== 0) {
    console.error(`Antigravity tmux diagnostics are in ${scratch}.`);
    throw new Error("Antigravity tmux acceptance failed", {
      cause: result.error,
    });
  }
  await rm(scratch, { recursive: true, force: true });
}
