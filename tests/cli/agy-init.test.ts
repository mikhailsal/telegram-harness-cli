import {
  mkdtempSync,
  mkdirSync,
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
let deps: Partial<CliDependencies>;
const version = "1.2.3";
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "thc-cli-"));
  output = "";
  const pkg = join(directory, "package");
  const settings = join(directory, "home", ".gemini", "antigravity-cli");
  mkdirSync(settings, { recursive: true });
  writeFileSync(join(settings, "settings.json"), '{"toolPermission":"strict"}');
  for (const path of ["dist/cli", "node_modules", "skills/telegram-history"])
    mkdirSync(join(pkg, path), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ version }));
  writeFileSync(join(pkg, "package-lock.json"), "{}");
  writeFileSync(join(pkg, "dist", "cli", "main.js"), "export {};");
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
    stderr: () => undefined,
    exec: () => Promise.resolve({ stdout: "ok", stderr: "" }),
  };
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

it("sets up an Antigravity-only project and probes ACP without Codex", async () => {
  const programs: string[] = [];
  const probes: string[] = [];
  deps.exec = (file) => {
    programs.push(file);
    return Promise.resolve({ stdout: "1.5.20", stderr: "" });
  };
  deps.probeAgy = (options) => {
    probes.push(options.executable);
    return Promise.resolve();
  };
  expect(
    await run(
      [
        "init",
        "--harness",
        "agy",
        "--token-file",
        join(directory, "token"),
        "--user-id",
        "123",
        "--sandbox",
        "read-only",
        "--no-start",
      ],
      deps,
    ),
  ).toBe(0);
  expect(programs).toContain("agy");
  expect(programs).not.toContain("codex");
  expect(probes).toEqual(["agy"]);
  expect(output).toContain("Network: open (agy)");
  const config: unknown = JSON.parse(
    readFileSync(join(directory, ".thc", "config.json"), "utf8"),
  );
  expect(config).toMatchObject({ harness: "agy", agy: { adapter: "acp" } });
  output = "";
  expect(await run(["doctor", "--json"], deps)).toBe(0);
  expect(JSON.parse(output)).toMatchObject({
    token: "ok",
    agy: true,
    version: { version: "1.5.20", fixture: "1.5.20", matches: true },
    acp: "ok",
    toolPermission: "strict",
    status: { harness: "agy", network: "open" },
  });
});

it("rejects a restricted setup when the default agy settings auto-approve", async () => {
  const settings = join(directory, "home", ".gemini", "antigravity-cli");
  mkdirSync(settings, { recursive: true });
  writeFileSync(
    join(settings, "settings.json"),
    '{"toolPermission":"always-proceed"}',
  );
  deps.probeAgy = () => Promise.reject(new Error("Probe should not start"));
  expect(
    await run(
      [
        "init",
        "--harness",
        "agy",
        "--token-file",
        join(directory, "token"),
        "--user-id",
        "123",
        "--sandbox",
        "workspace-write",
        "--no-start",
        "--json",
      ],
      deps,
    ),
  ).toBe(3);
  expect(output).toContain("toolPermission");
  expect(() => readFileSync(join(directory, ".thc", "config.json"))).toThrow();
});

it("switches an idle project and retains the prior session and queued turn", async () => {
  const folder = join(directory, ".thc");
  mkdirSync(folder);
  const configPath = join(folder, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      token: { file: join(directory, "token") },
      allowlist: [123],
      sandbox: "read-only",
    }),
  );
  const database = join(folder, "store.db");
  const time = "2026-11-29T00:00:00.000Z";
  const store = openStore(database);
  store.putEntity({ id: "project", directory, botId: "bot", createdAt: time });
  expect(
    store.activateSession(
      {
        id: "old-session",
        entityId: "project",
        harness: "codex-protocol",
        externalId: "codex-thread",
        startedAt: time,
        endedAt: null,
      },
      '{"kind":"protocol","sessionId":"codex-thread"}',
    ),
  ).toBe(true);
  store.createTurn({
    id: "queued-turn",
    entityId: "project",
    source: "telegram",
    createdAt: time,
  });
  store.close();
  deps.probeAgy = () => Promise.resolve();
  expect(await run(["init", "--harness", "agy", "--no-start"], deps)).toBe(0);
  expect(JSON.parse(readFileSync(configPath, "utf8"))).toMatchObject({
    harness: "agy",
  });
  const reopened = openStore(database);
  try {
    expect(reopened.getSession("old-session")?.endedAt).not.toBeNull();
    expect(reopened.getCursor("adapter-descriptor")).toBe("");
    expect(reopened.getTurn("queued-turn")?.status).toBe("queued");
  } finally {
    reopened.close();
  }
});
