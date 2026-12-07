import { expect, it, vi } from "vitest";
import { parseConfig } from "../../src/core/config.js";
import {
  diagnoseClaudeCode,
  verifyClaudeCode,
} from "../../src/cli/claudecode.js";
import { defaults } from "../../src/cli/context.js";
import { chooseHarness, requestedHarness } from "../../src/cli/init-options.js";
import { parseArguments } from "../../src/cli/arguments.js";

function dependencies(version: string, authCode = 0) {
  const env = {
    PATH: "/test/bin",
    THC_TEST_TOKEN: "test-credential",
    DISABLE_AUTOUPDATER: "0",
  };
  const exec = vi.fn((program: string, args: string[]) => {
    if (program !== "/test/bin/claude" && program !== "claude")
      return Promise.reject(new Error("not installed"));
    if (args[0] === "auth" && authCode !== 0)
      return Promise.reject(
        Object.assign(new Error("provider diagnostics"), { code: authCode }),
      );
    return Promise.resolve({ stdout: version, stderr: "" });
  });
  return { ...defaults(), env, exec, isTTY: false };
}
const config = parseConfig({
  token: { env: "THC_TEST_TOKEN" },
  allowlist: [1],
  harness: "claudecode",
  sandbox: "workspace-write",
  claudecode: { executable: "/test/bin/claude" },
});

it("checks the Claude binary and CLI sign-in with updates disabled in subprocesses", async () => {
  const deps = dependencies("2.1.337 (Claude Code)");
  expect(await diagnoseClaudeCode(config, "/work", deps)).toMatchObject({
    executable: "/test/bin/claude",
    version: { version: "2.1.337", required: "2.1.337", supported: true },
    claudeSdk: "ok",
    claudeLogin: "ok",
    claudeLoginScope: "cli",
    claudeSandbox: "workspace-write",
  });
  const launch = {
    cwd: "/work",
    env: { PATH: "/test/bin", DISABLE_AUTOUPDATER: "1" },
    timeout: 5000,
  };
  expect(deps.exec).toHaveBeenCalledWith(
    "/test/bin/claude",
    ["--version"],
    launch,
  );
  expect(deps.exec).toHaveBeenCalledWith(
    "/test/bin/claude",
    ["auth", "status"],
    launch,
  );
  await expect(
    verifyClaudeCode(config, "/work", deps),
  ).resolves.toBeUndefined();
  expect(deps.env.DISABLE_AUTOUPDATER).toBe("0");
});

it("distinguishes unsupported Claude versions, sign-in failures and inaccessible auth checks", async () => {
  const old = dependencies("2.1.336");
  await expect(verifyClaudeCode(config, "/work", old)).rejects.toThrow(
    /requires 2\.1\.337/u,
  );
  expect(old.exec).toHaveBeenCalledTimes(1);
  const newer = dependencies("2.2.0");
  await expect(verifyClaudeCode(config, "/work", newer)).rejects.toThrow(
    /requires 2\.1\.337/u,
  );
  expect(newer.exec).toHaveBeenCalledTimes(1);
  const unsigned = dependencies("2.1.337", 1);
  await expect(verifyClaudeCode(config, "/work", unsigned)).rejects.toThrow(
    /sign-in required/u,
  );
  const unavailable = dependencies("2.1.337", 2);
  await expect(verifyClaudeCode(config, "/work", unavailable)).rejects.toThrow(
    /unavailable/u,
  );
  const missing = {
    ...old,
    exec: vi.fn().mockRejectedValue(new Error("ENOENT")),
  };
  await expect(verifyClaudeCode(config, "/work", missing)).rejects.toThrow(
    /unavailable/u,
  );
});

it("selects Claude Code explicitly and when it is the only installed harness", async () => {
  const args = parseArguments(["init", "--harness", "claudecode"]);
  expect(requestedHarness(args)).toBe("claudecode");
  const deps = dependencies("2.1.337 (Claude Code)");
  expect(await chooseHarness(undefined, "/work", deps)).toBe("claudecode");
});
