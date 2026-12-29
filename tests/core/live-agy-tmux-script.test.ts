import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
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
  vi.stubEnv("TMPDIR", root);
  spawned.mockReset();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});
/** The scratch directory handed to the child, checked while the child runs. */
function childResult(status: number): () => string {
  let scratch = "";
  spawned.mockImplementation(
    (
      _program: string,
      _args: string[],
      options: { env: NodeJS.ProcessEnv },
    ) => {
      scratch = options.env.THC_AGY_TMUX_LIVE_DIR ?? "";
      expect(existsSync(join(scratch, "workspace"))).toBe(true);
      return { status };
    },
  );
  return () => scratch;
}

it("runs only the native tmux smoke test with the normal home and a new workspace", async () => {
  const scratch = childResult(0);
  expect(await runLive(args)).toBe(true);
  expect(spawned).toHaveBeenCalledTimes(1);
  expect(spawned.mock.calls[0]?.[0]).toBe(process.execPath);
  expect(spawned.mock.calls[0]?.[1]).toContain("live-agy-tmux.test.ts");
  expect(spawned.mock.calls[0]?.[2]).toMatchObject({
    env: { HOME: homedir() },
  });
  expect(scratch()).toContain("thc-live-agy-tmux-");
  expect(existsSync(scratch())).toBe(false);
});

it("refuses flags for other lanes", async () => {
  await expect(runLive([...args, "--offline"])).rejects.toThrow("Usage");
  expect(spawned).not.toHaveBeenCalled();
});

it("does not report a passing release check when the child fails, and keeps its workspace", async () => {
  const scratch = childResult(1);
  const logged = vi.spyOn(console, "error").mockReturnValue(undefined);
  await expect(runLive(args)).rejects.toThrow(
    "Antigravity tmux acceptance failed",
  );
  expect(existsSync(join(scratch(), "workspace"))).toBe(true);
  expect(logged).toHaveBeenCalledWith(expect.stringContaining(scratch()));
});
