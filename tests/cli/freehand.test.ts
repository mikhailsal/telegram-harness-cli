import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseArguments } from "../../src/cli/arguments.js";
import { attach } from "../../src/cli/attach.js";
import { defaults } from "../../src/cli/context.js";
import {
  diagnoseFreehand,
  offerFreehandTrust,
  verifyFreehand,
} from "../../src/cli/freehand.js";
import { switchedConfig } from "../../src/cli/init-options.js";
import { recoverWorkerAfterStop } from "../../src/cli/worker-recovery.js";
import { catalog } from "../../src/channels/index.js";
import { freehandLoginCommand, parseConfig } from "../../src/core/config.js";
import { freehandHarness } from "../../src/harnesses/freehand.js";
import { openStore } from "../../src/store/index.js";

let directory: string;
beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), "thc-freehand-")));
  await mkdir(join(directory, ".freehand"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function configuration(extra: Record<string, unknown> = {}) {
  return parseConfig({
    token: { env: "THC_TEST_TOKEN" },
    allowlist: [1],
    harness: "freehand",
    sandbox: "danger-full-access",
    ...extra,
  });
}

function dependencies({
  version = "freehand 0.1.6",
  loginCode = 0,
  repository = "",
} = {}) {
  const exec = vi.fn((program: string, args: string[]) => {
    if (program === "git")
      return repository
        ? Promise.resolve({ stdout: `${repository}\n`, stderr: "" })
        : Promise.reject(new Error("not a repository"));
    if (args[0] === "status" && loginCode)
      return Promise.reject(
        Object.assign(new Error("private account detail"), { code: loginCode }),
      );
    return version
      ? Promise.resolve({ stdout: version, stderr: "" })
      : Promise.reject(new Error("not installed"));
  });
  const stderr = vi.fn();
  const env = { THC_TEST_TOKEN: "fixture", PATH: "/usr/bin" };
  return { ...defaults(), home: directory, env, exec, stderr, isTTY: false };
}

function trust(projects: unknown) {
  return writeFile(
    join(directory, ".freehand", "config.json"),
    JSON.stringify({ projects }),
  );
}

it("checks the version, sign-in, and folder trust without the bot token", async () => {
  await trust({ [directory]: "trusted" });
  const deps = dependencies({ version: "freehand 0.10.0" });
  const checks = await diagnoseFreehand(configuration(), directory, deps);
  expect(checks).toEqual({
    harness: "freehand",
    executable: "freehand",
    version: { version: "0.10.0", required: ">=0.1.6", supported: true },
    freehandLogin: "ok",
    freehandSandbox: "ok",
    freehandTrust: "trusted",
  });
  expect(deps.exec).toHaveBeenCalledWith("freehand", ["status"], {
    cwd: directory,
    env: { PATH: "/usr/bin" },
    timeout: 10_000,
  });
  await verifyFreehand(configuration(), directory, deps);
  expect(deps.stderr).not.toHaveBeenCalled();
});

it("warns when Freehand would ignore the project instructions", async () => {
  const config = configuration();
  const deps = dependencies({ repository: "/repository" });
  const state = async () =>
    (await diagnoseFreehand(config, directory, deps)).freehandTrust;
  expect(await state()).toBe("not trusted yet");
  await trust({ "/repository": "untrusted" });
  expect(await state()).toBe("untrusted");
  await trust({ "/repository": "trusted" });
  expect(await state()).toBe("trusted");
  await trust([]);
  expect(await state()).toBe("not trusted yet");
  await writeFile(join(directory, ".freehand", "config.json"), "{");
  expect(await state()).toBe("unreadable");
  await expect(offer(["init"], deps)).rejects.toMatchObject({
    info: { code: "E_CONFIG" },
  });
});

function offer(
  args: string[],
  deps: ReturnType<typeof dependencies>,
  reply = "",
  config = configuration(),
) {
  const ask = vi.fn(() => Promise.resolve(reply));
  return offerFreehandTrust(
    parseArguments(args),
    config,
    directory,
    deps,
    ask,
  ).then(() => ask.mock.calls.length);
}
async function savedSettings() {
  const path = join(directory, ".freehand", "config.json");
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

it("saves the trust answer for Freehand and asks only once", async () => {
  const terminal = { ...dependencies(), isTTY: true };
  expect(await offer(["init"], terminal)).toBe(1);
  expect(await savedSettings()).toEqual({
    projects: { [directory]: "trusted" },
  });
  expect(await offer(["init"], terminal)).toBe(0);

  const repository = {
    ...dependencies({ repository: "/repository" }),
    isTTY: true,
  };
  await writeFile(
    join(directory, ".freehand", "config.json"),
    JSON.stringify({ model: "alpha", projects: { "/other": "trusted" } }),
  );
  expect(await offer(["init"], repository, "n")).toBe(1);
  expect(await offer(["init"], repository)).toBe(0);
  expect(await savedSettings()).toEqual({
    model: "alpha",
    projects: { "/other": "trusted", "/repository": "untrusted" },
  });
  expect(repository.stderr).toHaveBeenLastCalledWith(
    expect.stringContaining("thc init --trust-folder"),
  );
  expect(await offer(["init", "--trust-folder"], repository)).toBe(0);
  expect(await savedSettings()).toMatchObject({
    projects: { "/repository": "trusted" },
  });
});

it.each([
  ["y", "trusted"],
  [" YES ", "trusted"],
  ["Да", "trusted"],
  ["нет", "untrusted"],
  ["nope", "untrusted"],
  ["yn", "untrusted"],
])("reads the answer %j as %s", async (reply, level) => {
  await offer(["init"], { ...dependencies(), isTTY: true }, reply);
  expect(await savedSettings()).toEqual({ projects: { [directory]: level } });
});

it("finds a relative FREEHAND_HOME from the project folder", async () => {
  await trust({ [directory]: "trusted" });
  const deps = dependencies();
  const checks = await diagnoseFreehand(configuration(), directory, {
    ...deps,
    home: "/nonexistent",
    env: { ...deps.env, FREEHAND_HOME: ".freehand" },
  });
  expect(checks.freehandTrust).toBe("trusted");
});

it("never trusts a folder without a question or the flag", async () => {
  const deps = dependencies();
  expect(await offer(["init"], deps)).toBe(0);
  await expect(savedSettings()).rejects.toThrow("ENOENT");
  expect(deps.stderr).toHaveBeenCalledWith(
    expect.stringContaining("ignores AGENTS.md"),
  );
  const codex = configuration({ harness: "codex" });
  expect(await offer(["init"], deps, "", codex)).toBe(0);
  await expect(
    offer(["init", "--trust-folder"], deps, "", codex),
  ).rejects.toThrow("--trust-folder works only with Freehand");
});

it.each([
  [{ version: "freehand 0.1.5" }, "0.1.5 (requires 0.1.6 or later)"],
  [{ version: "" }, "unavailable (requires 0.1.6 or later)"],
  [{ loginCode: 1 }, "authentication check: sign-in required"],
  [{ loginCode: 7 }, "authentication check: unavailable"],
])("refuses to set up an unusable Freehand: %o", async (options, message) => {
  await expect(
    verifyFreehand(configuration(), directory, dependencies(options)),
  ).rejects.toMatchObject({
    info: { code: "E_DEPENDENCY" },
    message: expect.stringContaining(message) as string,
  });
});

it("accepts only the sandbox Freehand has", async () => {
  const config = configuration({ sandbox: "workspace-write" });
  await expect(
    verifyFreehand(config, directory, dependencies()),
  ).rejects.toMatchObject({
    info: {
      code: "E_CONFIG",
      fix: expect.stringContaining("--sandbox danger-full-access") as string,
    },
  });
  expect(
    await diagnoseFreehand(config, directory, dependencies()),
  ).toHaveProperty("freehandSandbox", expect.stringContaining("--sandbox"));
  await expect(freehandHarness.preflight?.(directory, config)).rejects.toThrow(
    "--sandbox danger-full-access",
  );
});

it("checks the installed version before the bridge starts", async () => {
  const executable = join(directory, "fake freehand");
  const config = configuration({ freehand: { executable } });
  await expect(freehandHarness.preflight?.(directory, config)).rejects.toThrow(
    "Use Freehand 0.1.6 or later",
  );
  await writeFile(executable, "#!/bin/sh\necho 'freehand 0.1.6'\n", {
    mode: 0o700,
  });
  await freehandHarness.preflight?.(directory, config);
  expect(freehandLoginCommand(config)).toBe(`'${executable}' login`);
});

it("drops its config key when the project moves to another agent", () => {
  const prior = configuration({ freehand: { executable: "/opt/freehand" } });
  const config = switchedConfig(
    parseArguments(["init", "--harness", "codex"]),
    prior,
  );
  expect(config?.harness).toBe("codex");
  expect(config).not.toHaveProperty("freehand");
});

it("does not offer a terminal attach yet", async () => {
  await expect(
    attach(
      parseArguments(["attach"]),
      dependencies(),
      directory,
      configuration(),
    ),
  ).rejects.toThrow("Freehand sessions do not support thc attach");
});

it("shows how to repair each kind of failure", () => {
  const config = configuration();
  const text = (errorCode?: "versionMismatch" | "processCleanupFailed") =>
    freehandHarness.telegram.failure?.(
      catalog.en,
      {
        kind: "turn-completed",
        sessionId: "session",
        cursor: "end",
        ...(errorCode ? { errorCode } : {}),
      },
      config,
    );
  expect(text("versionMismatch")).toBe(catalog.en.freehandVersionMismatch);
  expect(text("processCleanupFailed")).toContain("previous Freehand worker");
  expect(text()).toBe(catalog.en.freehandFailed);
});

async function savedBridge(
  cursors: Record<string, string>,
  folder = directory,
) {
  await mkdir(join(directory, ".thc"));
  await writeFile(
    join(directory, ".thc", "config.json"),
    JSON.stringify({ harness: "freehand" }),
  );
  const path = join(directory, ".thc", "store.db");
  const store = openStore(path);
  store.putEntity({
    id: "project",
    directory: folder,
    botId: "1",
    createdAt: "2026-01-01T00:00:00Z",
  });
  store.setCursor("entity-id", "project");
  for (const [name, value] of Object.entries(cursors))
    store.setCursor(name, value);
  store.close();
}

it.each([
  ["left in place", {}],
  ["written back by a terminal", { restored: true }],
])("removes a forced compaction setting %s after thc stop", async (_, state) => {
  const session = join(directory, "config.json");
  await writeFile(
    session,
    JSON.stringify({ compaction: { enabled: true, threshold_tokens: 1 } }),
  );
  await savedBridge({
    // Another boot: that process is certainly gone.
    "freehand-process": JSON.stringify({
      pid: 12345,
      start: "1",
      boot: "f6cd3ca0-548c-40ae-abea-f2b86169dd21",
      marker: "freehand-c746cbfd-104a-4021-b84b-ae209fafd006",
    }),
    "freehand-compaction": JSON.stringify({ path: session, ...state }),
  });
  await recoverWorkerAfterStop(directory);
  expect(JSON.parse(await readFile(session, "utf8"))).toEqual({});
});

it("reports a worker record it cannot verify", async () => {
  await savedBridge({ "freehand-process": '{"pid":0}' });
  await expect(recoverWorkerAfterStop(directory)).rejects.toMatchObject({
    info: { code: "E_DEPENDENCY" },
    message: "Could not verify that the previous Freehand worker stopped",
  });
});

it("leaves the worker of another folder alone", async () => {
  const session = join(directory, "config.json");
  const forced = '{"compaction":{"enabled":true,"threshold_tokens":1}}';
  await writeFile(session, forced);
  await savedBridge(
    { "freehand-compaction": JSON.stringify({ path: session }) },
    tmpdir(),
  );
  await expect(recoverWorkerAfterStop(directory)).rejects.toMatchObject({
    info: { code: "E_DEPENDENCY" },
  });
  expect(await readFile(session, "utf8")).toBe(forced);
});

it("does not hold thc stop up over a setting that was put back", async () => {
  const session = join(directory, "config.json");
  const record = { path: session, restored: true };
  await savedBridge(
    { "freehand-compaction": JSON.stringify(record) },
    tmpdir(),
  );
  await expect(recoverWorkerAfterStop(directory)).resolves.toBeUndefined();
});
