import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { parseConfig } from "../../src/core/config.js";
import {
  diagnoseClaudeCode,
  verifyClaudeCode,
} from "../../src/cli/claudecode.js";
import { defaults } from "../../src/cli/context.js";
import { chooseHarness, requestedHarness } from "../../src/cli/init-options.js";
import { parseArguments } from "../../src/cli/arguments.js";
import { claudeEnvironment } from "../../src/harnesses/claude-policy.js";

const directory = process.cwd();
const executable = realpathSync(process.execPath);

function dependencies(
  version: string,
  authCode = 0,
  authMethod = "claude.ai",
  subscriptionType: string | null = "max",
) {
  const env = {
    PATH: dirname(executable),
    THC_TEST_TOKEN: "test-credential",
    DISABLE_AUTOUPDATER: "0",
    ANTHROPIC_API_KEY: "fixture",
    ANTHROPIC_BASE_URL: "https://example.invalid",
    CLAUDE_CODE_USE_BEDROCK: "1",
  };
  const exec = vi.fn((program: string, args: string[]) => {
    if (program !== executable && program !== "claude")
      return Promise.reject(new Error("not installed"));
    if (args.at(-1) === "status" && authCode !== 0)
      return Promise.reject(
        Object.assign(new Error("provider diagnostics"), { code: authCode }),
      );
    const stdout =
      args.at(-1) === "status"
        ? JSON.stringify({
            loggedIn: true,
            authMethod,
            apiProvider: "firstParty",
            subscriptionType,
          })
        : version;
    return Promise.resolve({ stdout, stderr: "" });
  });
  return { ...defaults(), env, exec, isTTY: false };
}
const config = parseConfig({
  token: { env: "THC_TEST_TOKEN" },
  allowlist: [1],
  harness: "claudecode",
  sandbox: "workspace-write",
  claudecode: { executable },
});

it("checks the Claude binary and CLI sign-in with updates disabled in subprocesses", async () => {
  const deps = dependencies("2.1.337 (Claude Code)");
  expect(await diagnoseClaudeCode(config, directory, deps)).toMatchObject({
    executable,
    version: { version: "2.1.337", required: ">=2.1.337", supported: true },
    claudeSdk: "ok",
    claudeLogin: "ok",
    claudeLoginScope: "cli",
    claudeSandbox: "workspace-write",
  });
  const launch = {
    cwd: directory,
    env: {
      PATH: dirname(executable),
      DISABLE_AUTOUPDATER: "1",
      ANTHROPIC_CONFIG_DIR: join(
        directory,
        ".thc",
        "claude-api-profiles-disabled",
      ),
    },
    timeout: 5000,
  };
  expect(deps.exec).toHaveBeenCalledWith(executable, ["--version"], launch);
  expect(deps.exec).toHaveBeenCalledWith(
    executable,
    ["--setting-sources", "", "auth", "status"],
    launch,
  );
  await expect(
    verifyClaudeCode(config, directory, deps),
  ).resolves.toBeUndefined();
  expect(deps.env.DISABLE_AUTOUPDATER).toBe("0");
});

it.each(["2.1.338", "2.1.1000", "2.2.0", "3.0.0"])(
  "accepts Claude Code %s, newer than the tested minimum",
  async (version) => {
    await expect(
      verifyClaudeCode(
        config,
        directory,
        dependencies(`${version} (Claude Code)`),
      ),
    ).resolves.toBeUndefined();
  },
);

it("distinguishes unsupported Claude versions, sign-in failures and inaccessible auth checks", async () => {
  const old = dependencies("2.1.336");
  await expect(verifyClaudeCode(config, directory, old)).rejects.toThrow(
    /requires 2\.1\.337 or later/u,
  );
  expect(old.exec).toHaveBeenCalledTimes(1);
  const unsigned = dependencies("2.1.337", 1);
  await expect(verifyClaudeCode(config, directory, unsigned)).rejects.toThrow(
    /sign-in required/u,
  );
  const unavailable = dependencies("2.1.337", 2);
  await expect(
    verifyClaudeCode(config, directory, unavailable),
  ).rejects.toThrow(/unavailable/u);
  const missing = {
    ...old,
    exec: vi.fn().mockRejectedValue(new Error("ENOENT")),
  };
  await expect(verifyClaudeCode(config, directory, missing)).rejects.toThrow(
    /unavailable/u,
  );
});

it.each(["api_key", "third_party"])(
  "rejects a CLI login using %s",
  async (method) => {
    const deps = dependencies("2.1.337", 0, method);
    await expect(verifyClaudeCode(config, directory, deps)).rejects.toThrow(
      /subscription required/u,
    );
  },
);

it.each([null, "free"])("rejects a Claude login with tier %s", async (tier) => {
  const deps = dependencies("2.1.337", 0, "claude.ai", tier);
  await expect(verifyClaudeCode(config, directory, deps)).rejects.toThrow(
    /subscription required/u,
  );
});

function workspaceWithPathAliases(root: string) {
  const project = join(root, "project");
  const projectBin = join(project, "bin");
  const links = join(root, "links");
  const workspace = join(links, "workspace");
  const alias = join(root, "bin-link");
  const ambiguousPath = join(root, "path-alias");
  const ambiguousTarget = join(root, `other${delimiter}tools`);
  const tools = join(root, "tools");
  mkdirSync(projectBin, { recursive: true });
  mkdirSync(links);
  mkdirSync(tools);
  mkdirSync(ambiguousTarget);
  symlinkSync(project, workspace);
  symlinkSync(projectBin, alias);
  symlinkSync(ambiguousTarget, ambiguousPath);
  return {
    workspace,
    tools,
    path: ["", "bin", projectBin, alias, ambiguousPath, "../tools"].join(
      delimiter,
    ),
  };
}

it("filters project PATH directories from the Claude version and sign-in checks", async () => {
  const root = mkdtempSync(join(tmpdir(), "thc-claude-env-"));
  try {
    const { workspace, tools, path } = workspaceWithPathAliases(root);
    const deps = dependencies("2.1.337 (Claude Code)");
    deps.env.PATH = path;
    expect(await diagnoseClaudeCode(config, workspace, deps)).toMatchObject({
      claudeLogin: "ok",
    });
    const launch = {
      cwd: workspace,
      env: {
        PATH: realpathSync(tools),
        DISABLE_AUTOUPDATER: "1",
        ANTHROPIC_CONFIG_DIR: join(
          workspace,
          ".thc",
          "claude-api-profiles-disabled",
        ),
      },
      timeout: 5000,
    };
    expect(deps.exec).toHaveBeenCalledWith(executable, ["--version"], launch);
    expect(deps.exec).toHaveBeenCalledWith(
      executable,
      ["--setting-sources", "", "auth", "status"],
      launch,
    );
    const defaultPath = [
      ...new Set(["/usr/bin", "/bin"].map((entry) => realpathSync(entry))),
    ].join(delimiter);
    expect(claudeEnvironment(config, workspace, {}).PATH).toBe(defaultPath);
    expect(claudeEnvironment(config, workspace, { PATH: "" }).PATH).toBe(
      defaultPath,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("discovers Claude from trusted PATH entries without executing it", async () => {
  const args = parseArguments(["init", "--harness", "claudecode"]);
  expect(requestedHarness(args)).toBe("claudecode");
  const root = mkdtempSync(join(tmpdir(), "thc-claude-path-"));
  try {
    const workspace = join(root, "workspace");
    const bin = join(root, "bin");
    mkdirSync(workspace);
    mkdirSync(bin);
    writeFileSync(join(bin, "claude"), "", { mode: 0o700 });
    const deps = dependencies("2.1.337 (Claude Code)");
    deps.env.PATH = [workspace, bin].join(delimiter);

    expect(await chooseHarness(undefined, workspace, deps)).toBe("claudecode");
    writeFileSync(join(workspace, "claude"), "", { mode: 0o700 });
    expect(await chooseHarness(undefined, workspace, deps)).toBe("codex");
    expect(deps.exec.mock.calls.map(([program]) => program)).toEqual([
      "codex",
      "agy",
      "freehand",
      "codex",
      "agy",
      "freehand",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
