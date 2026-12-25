import { spawn } from "node:child_process";
import { once } from "node:events";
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
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  currentBoot,
  recordChild,
} from "../../src/adapters/claudecode/process.js";
import { run, type CliDependencies } from "../../src/cli/main.js";
import { openStore } from "../../src/store/index.js";

let directory: string;
let deps: Partial<CliDependencies>;

async function packageRoot(): Promise<string> {
  const root = join(directory, "package");
  for (const path of [
    "dist/cli",
    "dist/harnesses",
    "node_modules",
    "skills/telegram-history",
  ])
    await mkdir(join(root, path), { recursive: true });
  for (const [path, content] of Object.entries({
    "package.json": '{"version":"1.2.3"}',
    "package-lock.json": "{}",
    "dist/cli/main.js": "export {};",
    "dist/harnesses/freehand.js": "export {};",
    "skills/telegram-history/SKILL.md": "# History\n",
  }))
    await writeFile(join(root, path), content);
  return root;
}

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), "thc-freehand-")));
  await mkdir(join(directory, "home", ".freehand"), { recursive: true });
  await writeFile(
    join(directory, "token"),
    "123456:abcdefghijklmnopqrstuvwxyz",
    { mode: 0o600 },
  );
  deps = {
    cwd: directory,
    home: join(directory, "home"),
    packageRoot: await packageRoot(),
    env: {},
    isTTY: false,
    stdout: () => undefined,
    stderr: () => undefined,
    exec: (file) =>
      file === "git"
        ? Promise.reject(new Error("not a repository"))
        : Promise.resolve({
            stdout: file === "systemctl" ? "active" : "freehand 0.1.6",
            stderr: "",
          }),
  };
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const settings = () => join(directory, "home", ".freehand", "config.json");
async function readJson(path: string) {
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}
async function setUp() {
  const harness = ["--harness", "freehand", "--sandbox", "danger-full-access"];
  const access = ["--token-file", join(directory, "token"), "--user-id", "123"];
  const options = [...harness, ...access, "--trust-folder", "--no-start"];
  expect(await run(["init", ...options], deps)).toBe(0);
}

it("trusts the folder during setup and while the bridge runs", async () => {
  const trusted = { projects: { [directory]: "trusted" } };
  await setUp();
  expect(await readJson(settings())).toEqual(trusted);

  await writeFile(settings(), "{}");
  expect(await run(["init", "--trust-folder"], deps)).toBe(0);
  expect(await readJson(settings())).toEqual(trusted);
});

it("ends a leftover Freehand worker before switching to another agent", async () => {
  await setUp();
  const worker = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  const exited = once(worker, "exit");
  try {
    const owner = recordChild(worker.pid ?? 0, currentBoot(), () => undefined);
    const store = openStore(join(directory, ".thc", "store.db"));
    store.putEntity({
      id: "project",
      directory,
      botId: "123456",
      createdAt: "2026-01-01T00:00:00Z",
    });
    store.setCursor("entity-id", "project");
    store.setCursor("freehand-process", JSON.stringify(owner));
    store.close();
    const change = ["init", "--harness", "codex", "--no-start"];
    expect(await run(change, deps)).toBe(0);
    expect(await exited).toEqual([null, "SIGTERM"]);
  } finally {
    worker.kill("SIGKILL");
  }
  const config = join(directory, ".thc", "config.json");
  expect(await readJson(config)).toMatchObject({ harness: "codex" });
});
