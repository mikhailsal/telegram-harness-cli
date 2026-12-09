import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const spawned = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawnSync: spawned,
}));
const { runLive } = await import("../../scripts/test-live.ts");
const args = ["node", "script", "--harness", "agy-tmux"];
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "thc-agy-tmux-script-"));
  for (const part of ["home", "workspace"]) await mkdir(join(root, part));
  vi.stubEnv("THC_AGY_TMUX_LIVE_DIR", root);
  vi.stubEnv("HOME", join(root, "home"));
  spawned.mockReset().mockReturnValue({ status: 0 });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("runs only the native tmux smoke test with isolated user directories", async () => {
  expect(await runLive(args)).toBe(true);
  expect(spawned).toHaveBeenCalledTimes(1);
  expect(spawned.mock.calls[0]?.[0]).toBe(process.execPath);
  expect(spawned.mock.calls[0]?.[1]).toContain("live-agy-tmux.test.ts");
  expect(spawned.mock.calls[0]?.[2]).toMatchObject({
    env: {
      HOME: join(root, "home"),
      XDG_CONFIG_HOME: join(root, "home", ".config"),
    },
  });
});

it("refuses unsafe profiles, existing project state, and flags for other lanes", async () => {
  await expect(runLive([...args, "--offline"])).rejects.toThrow("Usage");
  vi.stubEnv("THC_AGY_TMUX_LIVE_DIR", "");
  await expect(runLive(args)).rejects.toThrow("Set THC_AGY_TMUX_LIVE_DIR");
  vi.stubEnv("THC_AGY_TMUX_LIVE_DIR", root);
  vi.stubEnv("HOME", root);
  await expect(runLive(args)).rejects.toThrow("disposable home");
  vi.stubEnv("HOME", join(root, "home"));
  const workspace = join(root, "workspace");
  await mkdir(join(workspace, ".thc"));
  await expect(runLive(args)).rejects.toThrow("existing .thc directory");
  await rm(workspace, { recursive: true });
  await symlink(join(root, "home"), workspace);
  await expect(runLive(args)).rejects.toThrow("scratch workspace");
  expect(spawned).not.toHaveBeenCalled();
});

it("does not report a passing release check when the child fails", async () => {
  spawned.mockReturnValue({ status: 1 });
  await expect(runLive(args)).rejects.toThrow(
    "Isolated Antigravity tmux acceptance failed",
  );
});
