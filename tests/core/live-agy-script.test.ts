import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ home: "", temporary: "", status: 0 }));
const spawned = vi.hoisted(() => vi.fn());
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  homedir: () => state.home,
  tmpdir: () => state.temporary,
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawnSync: spawned,
}));
const { runAgyLive } = await import("../../scripts/live-agy.ts");

let base = "";
beforeEach(() => {
  base = mkdtempSync(join("/tmp", "thc-live-agy-test-"));
  state.home = join(base, "home");
  state.temporary = join(base, "tmp");
  mkdirSync(state.home, { recursive: true });
  mkdirSync(state.temporary);
  state.status = 0;
  spawned.mockImplementation(() => ({
    status: state.status,
    error: undefined,
  }));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function spawnedFolders() {
  const options = spawned.mock.calls[0]?.[2] as
    { env: Record<string, string> } | undefined;
  const profile = options?.env.THC_AGY_LIVE_APP_DATA;
  const root = options?.env.THC_AGY_LIVE_ROOT;
  if (!profile || !root)
    throw new Error("The ACP runner did not receive sandbox paths");
  return { profile, root };
}

it("creates only an owned profile and wrapper, then removes both on success", async () => {
  await runAgyLive();
  const { profile, root } = spawnedFolders();
  expect(profile).toMatch(/thc-live-/u);
  expect(root).toMatch(/thc-live-agy-/u);
  expect(existsSync(profile)).toBe(false);
  expect(existsSync(root)).toBe(false);
  expect(existsSync(join(state.home, ".gemini", "settings.json"))).toBe(false);
});

it("retains owned diagnostics after the mocked child fails", async () => {
  state.status = 1;
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await expect(runAgyLive()).rejects.toThrow(
    "Isolated Antigravity ACP acceptance failed",
  );
  const { profile, root } = spawnedFolders();
  expect(existsSync(profile)).toBe(true);
  expect(existsSync(root)).toBe(true);
  expect(await readFile(join(profile, "settings.json"), "utf8")).toContain(
    "strict",
  );
  expect(error).toHaveBeenCalled();
});
