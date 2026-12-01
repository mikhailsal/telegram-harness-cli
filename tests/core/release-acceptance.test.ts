import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import {
  liveOptions,
  liveHarness,
  runAgyAcceptance,
  newRecord,
  runAcceptance,
  runLive,
  checkedScenario,
} from "../../scripts/test-live.ts";
import type { AcceptanceOperations } from "../../scripts/test-live.ts";

const passing = {
  schema: 2,
  result: "passed",
  dirty: false,
  fingerprint: "digest",
  artifact: "a".repeat(64),
  node: "v24",
  npm: "11",
  head: "commit",
  tree: "tree",
  version: "1.2.3",
  codex: "codex 1",
  date: "2026-01-01T23:00:00Z",
  adapters: { protocol: "passed", tmux: "passed" },
};
function acceptanceOperations(): AcceptanceOperations {
  return {
    command: (program, args) =>
      program !== "git"
        ? "installed"
        : args[0] === "status"
          ? ""
          : args[1] === "HEAD^{tree}"
            ? "tree"
            : "commit",
    fingerprint: () => "source",
    artifact: () => "artifact",
    build: () =>
      Promise.resolve({
        root: "/tmp/synthetic",
        artifact: "artifact",
        node: "v24",
        npm: "11",
      }),
    scenario: () => Promise.resolve({ acceptance: () => Promise.resolve() }),
    packageFile: () => Promise.resolve('{"version":"1.2.3"}'),
    pinned: () => ({ node: "v24", npm: "11" }),
  };
}
it("accepts only both adapters against the unchanged isolated artifact", async () => {
  const record = newRecord();
  const ops = acceptanceOperations();
  const adapters: string[] = [];
  const pinned: unknown[] = [];
  ops.scenario = () =>
    Promise.resolve({
      acceptance: (adapter, _root, settings) => {
        adapters.push(adapter);
        pinned.push(settings);
        return Promise.resolve();
      },
    });
  await runAcceptance(record, {}, ["node", "script"], ops);
  expect(pinned).toEqual([{ effort: "low" }, { effort: "low" }]);
  expect(record).toMatchObject({
    result: "passed",
    model: "default",
    effort: "low",
    dirty: false,
    fingerprint: "source",
    artifact: "artifact",
    adapters: { protocol: "passed", tmux: "passed" },
  });
  expect(adapters).toEqual(["protocol", "tmux"]);
  const dirty = newRecord();
  await runAcceptance(dirty, {}, ["node", "script", "--allow-dirty"], ops);
  expect(dirty.dirty).toBe(true);
});

it("refuses a clean run on another toolchain than the tag check uses", async () => {
  const ops = acceptanceOperations();
  ops.pinned = () => ({ node: "v24.22.0", npm: "11.19.1" });
  let started = false;
  ops.scenario = () => {
    started = true;
    return Promise.resolve({ acceptance: () => Promise.resolve() });
  };
  const clean = newRecord();
  await expect(
    runAcceptance(clean, {}, ["node", "script"], ops),
  ).rejects.toThrow(
    "Release needs Node v24.22.0 with npm 11.19.1 (the tag workflow's toolchain: Node from .nvmrc, npm from RELEASE_NPM in scripts/release.ts); this run has Node v24 with npm 11",
  );
  expect(started).toBe(false);
  expect(clean.result).toBe("failed");
  const dirty = newRecord();
  await runAcceptance(dirty, {}, ["node", "script", "--allow-dirty"], ops);
  expect(dirty).toMatchObject({ result: "passed", dirty: true });
});

it("pins a low effort unless the run names a model or an effort", () => {
  const args = (...rest: string[]) => liveOptions(["node", "script", ...rest]);
  expect(args()).toEqual({ allowDirty: false, settings: { effort: "low" } });
  expect(
    args("--model", "gpt-test", "--allow-dirty", "--effort", "high"),
  ).toEqual({
    allowDirty: true,
    settings: { model: "gpt-test", effort: "high" },
  });
  for (const bad of [
    ["--model"],
    ["--effort", "--allow-dirty"],
    ["--model", 'x"y'],
    ["--speed", "fast"],
  ])
    expect(() => args(...bad)).toThrow("Usage");
});

it("selects the offline agy lane without changing Codex options or its receipt", () => {
  expect(liveHarness(["node", "script"])).toEqual({
    harness: "codex",
    offline: false,
    args: ["node", "script"],
  });
  expect(
    liveHarness(["node", "script", "--harness", "agy", "--offline"]),
  ).toEqual({
    harness: "agy",
    offline: true,
    args: ["node", "script"],
  });
  const calls: string[][] = [];
  runAgyAcceptance(
    ["node", "script", "--harness=agy", "--offline"],
    (program, args) => {
      calls.push([program, ...args]);
      return "";
    },
  );
  expect(calls).toHaveLength(2);
  expect(calls.map((call) => call.at(-1))).toEqual([
    "agy-runtime.test.ts",
    "adapter.test.ts",
  ]);
  expect(() => liveHarness(["node", "script", "--harness", "tmux"])).toThrow(
    "Usage",
  );
});

it("rejects changed sources, artifact, dirty trees, and failed adapters", async () => {
  const args = ["node", "script"];
  const changed = acceptanceOperations();
  changed.fingerprint = (() => {
    let count = 0;
    return () => (++count < 3 ? "source" : "changed");
  })();
  await expect(runAcceptance(newRecord(), {}, args, changed)).rejects.toThrow(
    "Working tree changed",
  );
  const artifact = acceptanceOperations();
  artifact.artifact = () => "changed";
  const neverRun = vi.fn().mockResolvedValue(undefined);
  artifact.scenario = () => Promise.resolve({ acceptance: neverRun });
  await expect(runAcceptance(newRecord(), {}, args, artifact)).rejects.toThrow(
    "Build artifact changed",
  );
  expect(neverRun).not.toHaveBeenCalled();
  const dirty = acceptanceOperations();
  const command = dirty.command;
  dirty.command = (program, argv) =>
    argv[0] === "status" ? "dirty" : command(program, argv);
  await expect(runAcceptance(newRecord(), {}, args, dirty)).rejects.toThrow(
    "clean working tree",
  );
  const failure = acceptanceOperations();
  failure.scenario = () =>
    Promise.resolve({
      acceptance: () => Promise.reject(new Error("synthetic failure")),
    });
  await expect(runAcceptance(newRecord(), {}, args, failure)).rejects.toThrow(
    "synthetic failure",
  );
  await expect(
    runAcceptance(newRecord(), {}, [...args, "--unknown"], failure),
  ).rejects.toThrow("Usage");
  const invalid = acceptanceOperations();
  invalid.packageFile = () => Promise.resolve("{}");
  await expect(runAcceptance(newRecord(), {}, args, invalid)).rejects.toThrow(
    "Invalid package version",
  );
});

it("writes the live record after success or failure and removes the temporary build", async () => {
  const { mkdtemp, mkdir, readFile, rm, writeFile } =
    await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const root = await mkdtemp(join(tmpdir(), "thc-record-"));
  const prior = process.cwd();
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    process.chdir(root);
    await mkdir(".quality");
    await writeFile(".quality/test-live.json", JSON.stringify(passing));
    expect(await runLive(["node", "script", "--invalid"])).toBe(false);
    expect(
      JSON.parse(await readFile(".quality/test-live.json", "utf8")),
    ).toMatchObject({ result: "failed" });
    const ops = acceptanceOperations();
    const buildRoot = join(root, "temporary-build");
    await mkdir(buildRoot);
    ops.build = () =>
      Promise.resolve({
        root: buildRoot,
        artifact: "artifact",
        node: "v24",
        npm: "11",
      });
    expect(await runLive(["node", "script"], ops)).toBe(true);
    expect(
      JSON.parse(await readFile(".quality/test-live.json", "utf8")),
    ).toMatchObject({ result: "passed" });
    await expect(readFile(buildRoot)).rejects.toThrow();
  } finally {
    process.chdir(prior);
    error.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

async function initializeArtifact(root: string): Promise<void> {
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(join(root, "dist"));
  await mkdir(join(root, "skills"));
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await writeFile(join(root, "npm-shrinkwrap.json"), "{}");
}
type Manifest = Partial<
  Record<
    "dependencies" | "optionalDependencies" | "peerDependencies",
    Record<string, string>
  >
>;
const dependencyFields = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;
/**
 * Where Node finds `name` from the package in `from`: in its own node_modules,
 * then in each enclosing one.
 */
function installedPackage(from: string, name: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    if (dir === ".") return undefined;
  }
}
/**
 * The top-level installed packages a live self-check loads: the runtime
 * dependencies and Vitest, with their own, each found as Node finds it. A
 * nested package travels with the top-level package that holds it. Copying
 * only these, and none of this checkout's run caches, keeps the test fast on a
 * busy machine; the reads are synchronous for the same reason.
 */
function selfCheckPackages(): string[] {
  const manifest = (dir: string): Manifest =>
    JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Manifest;
  const found = new Set<string>();
  const pending = Object.keys(manifest(".").dependencies ?? {})
    .concat("vitest")
    .map((name) => installedPackage(".", name));
  while (pending.length) {
    const dir = pending.pop();
    if (!dir || found.has(dir)) continue;
    found.add(dir);
    const own = manifest(dir);
    for (const name of dependencyFields.flatMap((field) =>
      Object.keys(own[field] ?? {}),
    ))
      pending.push(installedPackage(dir, name));
  }
  const topLevel = [...found].map((dir) =>
    dir.replace(/^node_modules\/((?:@[^/]+\/)?[^/]+).*$/, "$1"),
  );
  return [...new Set(topLevel)];
}
async function copyInstalledModules(root: string): Promise<void> {
  const { cp, mkdir } = await import("node:fs/promises");
  const { constants } = await import("node:fs");
  const source = resolve("node_modules");
  const destination = join(root, "node_modules");
  const results = await Promise.allSettled(
    selfCheckPackages().map(async (name) => {
      await mkdir(dirname(join(destination, name)), { recursive: true });
      await cp(join(source, name), join(destination, name), {
        recursive: true,
        mode: constants.COPYFILE_FICLONE,
      });
    }),
  );
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length)
    throw new AggregateError(
      failures.map((failure): unknown => failure.reason),
      "Failed to clone installed dependencies",
    );
}
it("checks live scenarios without modifying the isolated artifact", async () => {
  const { cp, mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const root = await mkdtemp(join(tmpdir(), "thc-live-checks-"));
  try {
    await initializeArtifact(root);
    await cp(resolve("src"), join(root, "src"), { recursive: true });
    await copyInstalledModules(root);
    // checkedScenario fingerprints the artifact before and after its own run
    // and throws if it changed; the next test proves that check.
    expect((await checkedScenario(root)).acceptance).toBeTypeOf("function");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 90_000);

it("rejects a self-check that mutates installed dependencies before loading the scenario", async () => {
  const { mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const root = await mkdtemp(join(tmpdir(), "thc-live-tamper-"));
  try {
    await initializeArtifact(root);
    await mkdir(join(root, "node_modules/vitest"), { recursive: true });
    await writeFile(
      join(root, "node_modules/vitest/vitest.mjs"),
      `import { writeFileSync } from "node:fs"; import { join } from "node:path"; const root=process.argv[process.argv.indexOf("--root")+1]; writeFileSync(join(root,"node_modules","tampered"),"x");`,
    );
    await expect(checkedScenario(root)).rejects.toThrow(
      "Build artifact changed during live self-check",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
