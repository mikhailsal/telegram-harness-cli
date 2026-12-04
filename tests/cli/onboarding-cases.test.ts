import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { run, type CliDependencies } from "../../src/cli/main.js";
import { openStore } from "../../src/store/index.js";

let directory: string;
let output: string;
let errors: string;
let deps: Partial<CliDependencies>;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "thc-onboarding-"));
  output = "";
  errors = "";
  const pkg = join(directory, "package");
  for (const path of ["dist/cli", "node_modules", "skills/telegram-history"])
    mkdirSync(join(pkg, path), { recursive: true });
  writeFileSync(join(pkg, "package.json"), '{"version":"1.2.3"}');
  writeFileSync(join(pkg, "package-lock.json"), "{}");
  writeFileSync(join(pkg, "dist", "cli", "main.js"), "export {};\n");
  writeFileSync(
    join(pkg, "skills", "telegram-history", "SKILL.md"),
    "# History\n",
  );
  writeFileSync(join(directory, "token"), "123456:abcdefghijklmnopqrstuvwxyz", {
    mode: 0o600,
  });
  deps = {
    cwd: directory,
    home: join(directory, "home"),
    packageRoot: pkg,
    env: {},
    isTTY: false,
    stdout: (text) => {
      output += text;
    },
    stderr: (text) => {
      errors += text;
    },
    exec: () => Promise.resolve({ stdout: "ok", stderr: "" }),
  };
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const initArgs = (sandbox: string): string[] => [
  "init",
  "--token-file",
  join(directory, "token"),
  "--user-id",
  "123",
  "--sandbox",
  sandbox,
  "--yes",
];

it("waits for a delivered answer, not the runtime-ready signal", async () => {
  const at = Date.parse("2026-10-31T12:00:00.000Z");
  let clock = at;
  let sleeps = 0;
  deps.now = () => clock;
  deps.sleep = (milliseconds) => {
    clock += milliseconds;
    sleeps++;
    const store = openStore(join(directory, ".thc", "store.db"));
    try {
      store.setCursor("runtime-ready", new Date(clock).toISOString());
      if (sleeps === 2)
        store.setCursor("first-delivery-at", new Date(clock).toISOString());
    } finally {
      store.close();
    }
    return Promise.resolve();
  };
  expect(await run(initArgs("workspace-write"), deps)).toBe(0);
  expect(sleeps).toBe(2);
  expect(output).toContain("first answer in 1 s");
});

it("preserves a hand-edited skill on update unless force is explicit", async () => {
  expect(await run([...initArgs("read-only"), "--no-start"], deps)).toBe(0);
  const skill = join(directory, ".agents", "skills", "thc", "SKILL.md");
  writeFileSync(skill, "My own instructions\n");
  expect(await run(["init", "--update", "--no-start"], deps)).toBe(0);
  expect(readFileSync(skill, "utf8")).toBe("My own instructions\n");
  expect(await run(["init", "--update", "--force", "--no-start"], deps)).toBe(
    0,
  );
  expect(readFileSync(skill, "utf8")).toBe("# History\n");
});

it("runs doctor after the first-answer deadline without claiming success", async () => {
  let now = Date.parse("2026-10-31T12:00:00Z");
  deps.now = () => now;
  deps.sleep = () => {
    now += 120000;
    return Promise.resolve();
  };
  expect(await run(initArgs("read-only"), deps)).toBe(0);
  expect(output).toContain("No first answer within 120 s");
  expect(output).not.toContain("Working: first answer");
});

it("rejects token files readable by another user", async () => {
  chmodSync(join(directory, "token"), 0o644);
  expect(await run([...initArgs("read-only"), "--no-start"], deps)).toBe(3);
  expect(errors).toContain("E_CONFIG");
  expect(output).not.toContain("abcdefghijklmnop");
});
