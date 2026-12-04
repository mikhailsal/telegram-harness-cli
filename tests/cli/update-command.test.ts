import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { run, type CliDependencies } from "../../src/cli/main.js";
import { githubReleaseResponse } from "../fakes/github-release.js";

let directory: string;
function pin(version: string): void {
  writeFileSync(join(directory, ".thc", "version"), version);
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "thc-update-command-"));
  mkdirSync(join(directory, ".thc"));
  writeFileSync(
    join(directory, ".thc", "config.json"),
    JSON.stringify({
      token: { file: join(directory, "token") },
      allowlist: [123],
      sandbox: "read-only",
      harness: "agy",
    }),
  );
  pin("0.3.0");
  vi.stubGlobal("fetch", () => Promise.resolve(githubReleaseResponse("0.4.0")));
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(directory, { recursive: true, force: true });
});

it("uses the release tag's bootstrap and preserves the project harness", async () => {
  const exec = vi.fn(() => Promise.resolve({ stdout: "", stderr: "" }));
  expect(await run(["update", "--no-start"], { cwd: directory, exec })).toBe(0);
  expect(exec).toHaveBeenNthCalledWith(
    1,
    "curl",
    expect.arrayContaining([
      "https://raw.githubusercontent.com/mikhailsal/telegram-harness-cli/v0.4.0/install.sh",
    ]),
    expect.anything(),
  );
  expect(exec).toHaveBeenNthCalledWith(
    2,
    "bash",
    [
      expect.stringContaining("install.sh"),
      "--release",
      "0.4.0",
      "--update",
      "--harness",
      "agy",
      "--no-start",
    ],
    expect.objectContaining({ cwd: directory, inherit: true }),
  );
});

it("reports that the selected version is current without executing an installer", async () => {
  pin("0.4.0");
  const stdout = vi.fn();
  const exec = vi.fn();
  expect(
    await run(["update", "--json"], { cwd: directory, stdout, exec }),
  ).toBe(0);
  expect(stdout).toHaveBeenCalledWith('{"version":"0.4.0","updated":false}\n');
  expect(exec).not.toHaveBeenCalled();
});

it("reports a missing release without attempting a download", async () => {
  vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
  const stderr = vi.fn();
  expect(await run(["update"], { cwd: directory, stderr })).toBe(4);
  expect(stderr).toHaveBeenCalledWith(
    expect.stringContaining("installable release on GitHub"),
  );
});

it("explains why a release without a packaged build cannot be installed", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.resolve(Response.json({ tag_name: "v0.3.0", assets: [] })),
  );
  const exec = vi.fn();
  const stderr = vi.fn();
  expect(await run(["update"], { cwd: directory, stderr, exec })).toBe(4);
  expect(stderr).toHaveBeenCalledWith(
    expect.stringContaining(
      "release v0.3.0 has no verified installation archive",
    ),
  );
  expect(exec).not.toHaveBeenCalled();
});

it("relays the installer's JSON result and progress on separate streams", async () => {
  const result =
    '{"result":{"version":"0.4.0","first_answer":{"status":"not_applicable"}}}\n';
  const exec = vi
    .fn<CliDependencies["exec"]>()
    .mockResolvedValue({ stdout: result, stderr: "Preparing release\n" });
  const stdout = vi.fn();
  const stderr = vi.fn();
  expect(
    await run(["update", "--json"], { cwd: directory, exec, stdout, stderr }),
  ).toBe(0);
  expect(exec).toHaveBeenNthCalledWith(
    2,
    "bash",
    expect.arrayContaining(["--json"]),
    expect.objectContaining({ inherit: false }),
  );
  expect(exec.mock.calls[1]?.[2]?.env?.THC_INSTALL_NO_TTY).toBe("1");
  expect(stdout).toHaveBeenCalledWith(result);
  expect(stderr).toHaveBeenCalledWith("Preparing release\n");
});

it("reports a failed download before any setup is attempted", async () => {
  const exec = vi.fn().mockRejectedValue(new Error("offline"));
  const stdout = vi.fn();
  expect(
    await run(["update", "--json"], { cwd: directory, exec, stdout }),
  ).toBe(4);
  expect(exec).toHaveBeenCalledTimes(1);
  expect(stdout).toHaveBeenCalledWith(
    expect.stringContaining('"side_effects":"none"'),
  );
  expect(stdout).toHaveBeenCalledWith(
    expect.stringContaining("Could not download the GitHub installer"),
  );
});

it("rejects positional arguments before trying to update", async () => {
  const stderr = vi.fn();
  expect(await run(["update", "0.4.0"], { cwd: directory, stderr })).toBe(2);
  expect(stderr).toHaveBeenCalledWith(
    expect.stringContaining("does not accept positional arguments"),
  );
});

it("reports an interrupted installer and suggests checking the project", async () => {
  const exec = vi
    .fn()
    .mockResolvedValueOnce({ stdout: "", stderr: "" })
    .mockRejectedValueOnce(new Error("interrupted"));
  const stdout = vi.fn();
  expect(
    await run(["update", "--json"], { cwd: directory, exec, stdout }),
  ).toBe(4);
  expect(stdout).toHaveBeenCalledWith(
    expect.stringContaining('"side_effects":"unknown"'),
  );
  expect(stdout).toHaveBeenCalledWith(expect.stringContaining("thc status"));
});
