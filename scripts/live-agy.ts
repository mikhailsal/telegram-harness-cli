import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";

const launcher = [
  "#!/bin/sh",
  '[ "$1" = acp ] || exit 2',
  "shift",
  'exec "$THC_AGY_LIVE_EXECUTABLE" acp --app-data-dir "$THC_AGY_LIVE_APP_NAME" "$@"',
  "",
].join("\n");

function isolatedRun(root: string, profile: string, wrapper: string) {
  return spawnSync(
    process.execPath,
    [
      join(process.cwd(), "node_modules/vitest/vitest.mjs"),
      "run",
      "--root",
      join(process.cwd(), "tests/live"),
      "live-agy-real.test.ts",
    ],
    {
      stdio: "inherit",
      timeout: 180_000,
      env: {
        ...process.env,
        THC_AGY_LIVE_WRAPPER: wrapper,
        THC_AGY_LIVE_ROOT: root,
        THC_AGY_LIVE_APP_DATA: profile,
        THC_AGY_LIVE_APP_NAME: basename(profile),
        THC_AGY_LIVE_EXECUTABLE: process.env.THC_AGY_LIVE_EXECUTABLE ?? "agy",
      },
    },
  );
}

export async function runAgyLive(): Promise<void> {
  const data = join(homedir(), ".gemini");
  await mkdir(data, { mode: 0o700, recursive: true });
  const profile = await mkdtemp(join(data, "thc-live-"));
  let root: string | undefined;
  let failed = false;
  try {
    root = await mkdtemp(join(tmpdir(), "thc-live-agy-"));
    const wrapper = join(root, "agy-isolated.sh");
    await writeFile(
      join(profile, "settings.json"),
      '{"toolPermission":"strict"}',
      { mode: 0o600 },
    );
    await writeFile(wrapper, launcher, { mode: 0o700 });
    const result = isolatedRun(root, profile, wrapper);
    failed = result.status !== 0;
    if (failed)
      throw new Error("Isolated Antigravity ACP acceptance failed", {
        cause: result.error,
      });
  } finally {
    if (failed)
      console.error(
        `Antigravity diagnostics are in ${root ?? ""} and ${profile}.`,
      );
    else {
      if (root) await rm(root, { recursive: true, force: true });
      await rm(profile, { recursive: true, force: true });
    }
  }
}
