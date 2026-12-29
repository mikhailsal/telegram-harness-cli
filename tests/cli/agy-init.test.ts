import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as paneProcess from "../../src/adapters/pane-process.js";
import { run, type CliDependencies } from "../../src/cli/main.js";
import { processIdentity } from "../../src/core/agy-attach.js";
import { offlineAdapter } from "../../src/core/runtime-util.js";
import { codexHarness } from "../../src/harnesses/codex.js";
import { openStore, SCHEMA_VERSION } from "../../src/store/index.js";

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
  for (const path of [
    "dist/cli",
    "dist/harnesses",
    "node_modules",
    "skills/telegram-history",
  ])
    mkdirSync(join(pkg, path), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ version }));
  writeFileSync(join(pkg, "package-lock.json"), "{}");
  writeFileSync(join(pkg, "dist", "cli", "main.js"), "export {};");
  writeFileSync(join(pkg, "dist", "harnesses", "agy.js"), "export {};");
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

function seedCodexInstall(version: string): void {
  const installed = join(directory, "home", ".local", "share", "thc", version);
  mkdirSync(join(installed, "dist", "cli"), { recursive: true });
  writeFileSync(join(installed, "dist", "cli", "main.js"), "export {};");
  writeFileSync(join(installed, "package.json"), JSON.stringify({ version }));
  writeFileSync(
    join(installed, "version.json"),
    JSON.stringify({ version, schema: SCHEMA_VERSION }),
  );
}

it("sets up an Antigravity-only project and probes ACP without Codex", async () => {
  const programs: string[] = [];
  const probes: string[] = [];
  deps.exec = (file) => {
    programs.push(file);
    return Promise.resolve({ stdout: "1.5.21", stderr: "" });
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
  expect(config).not.toHaveProperty("claudecode");
  output = "";
  expect(await run(["doctor", "--json"], deps)).toBe(0);
  expect(JSON.parse(output)).toMatchObject({
    token: "ok",
    agy: true,
    version: { version: "1.5.21", fixture: "1.5.21", matches: true },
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

function seedSwitchState(): string {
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
  seedCodexInstall("1.2.2");
  writeFileSync(join(folder, "version"), "1.2.2\n");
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
  return database;
}

it("switches an idle project and retains the prior session and queued turn", async () => {
  const database = seedSwitchState();
  const folder = join(directory, ".thc");
  const configPath = join(folder, "config.json");
  deps.probeAgy = () => Promise.resolve();
  expect(
    await run(["init", "--harness", "agy", "--update", "--no-start"], deps),
  ).toBe(0);
  expect(JSON.parse(readFileSync(configPath, "utf8"))).toMatchObject({
    harness: "agy",
  });
  expect(readFileSync(join(folder, "version"), "utf8")).toBe(`${version}\n`);
  const unitDirectory = join(directory, "home", ".config", "systemd", "user");
  const [unit] = readdirSync(unitDirectory);
  expect(readFileSync(join(unitDirectory, unit ?? ""), "utf8")).toContain(
    join("thc", version, "dist", "cli", "main.js"),
  );
  const reopened = openStore(database);
  try {
    expect(reopened.getSession("old-session")?.endedAt).not.toBeNull();
    expect(reopened.getCursor("adapter-descriptor")).toBe("");
    expect(reopened.getTurn("queued-turn")?.status).toBe("queued");
  } finally {
    reopened.close();
  }
});

it("can select a pre-Claude version after switching back to Codex", async () => {
  seedSwitchState();
  const configPath = join(directory, ".thc", "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      token: { file: join(directory, "token") },
      allowlist: [123],
      sandbox: "read-only",
      claudecode: { executable: "/test/bin/claude" },
    }),
  );
  writeFileSync(
    join(directory, "package", "dist", "harnesses", "claudecode.js"),
    "export {};",
  );
  deps.exec = (_, args) =>
    Promise.resolve({
      stdout:
        args.at(-1) === "status"
          ? '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max"}'
          : "2.1.337",
      stderr: "",
    });
  const select = (...options: string[]) =>
    run(["init", "--no-start", ...options], deps);

  expect(await select("--harness", "claudecode", "--update")).toBe(0);
  expect(JSON.parse(readFileSync(configPath, "utf8"))).toMatchObject({
    harness: "claudecode",
    claudecode: { executable: "/test/bin/claude" },
  });

  expect(await select("--harness", "codex")).toBe(0);
  expect(await select("--to", "1.2.2")).toBe(0);
  const config = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
  expect(config).toMatchObject({ harness: "codex" });
  expect(config).not.toHaveProperty("claudecode");
  expect(readFileSync(join(directory, ".thc", "version"), "utf8")).toBe(
    "1.2.2\n",
  );
});

it.each([
  { from: "codex", to: "agy", pinned: "1.2.2", selected: "1.2.2" },
  { from: "codex", to: "agy", pinned: version, selected: version },
  { from: "agy", to: "codex", pinned: version, selected: "1.2.2" },
])(
  "preserves the $from config and pin when switching to $to with incompatible build $selected",
  async ({ from, to, pinned, selected }) => {
    const folder = join(directory, ".thc");
    mkdirSync(folder);
    const config = JSON.stringify({
      harness: from,
      token: { file: join(directory, "token") },
      allowlist: [123],
      sandbox: "read-only",
    });
    const configPath = join(folder, "config.json");
    writeFileSync(configPath, config);
    seedCodexInstall(selected);
    writeFileSync(join(folder, "version"), `${pinned}\n`);
    deps.probeAgy = () => Promise.resolve();
    const target = selected === pinned ? [] : ["--to", selected];
    expect(
      await run(
        ["init", "--harness", to, ...target, "--no-start", "--json"],
        deps,
      ),
    ).toBe(4);
    const { error } = JSON.parse(output) as {
      error: { code: string; fix: string };
    };
    expect(error.code).toBe("E_DEPENDENCY");
    expect(error.fix).toContain("--update");
    expect(readFileSync(configPath, "utf8")).toBe(config);
    expect(readFileSync(join(folder, "version"), "utf8")).toBe(`${pinned}\n`);
  },
);

function seedTmux(startTime: string): void {
  const folder = join(directory, ".thc");
  mkdirSync(folder);
  writeFileSync(
    join(folder, "config.json"),
    JSON.stringify({
      token: { file: join(directory, "token") },
      allowlist: [123],
      sandbox: "read-only",
      codex: { adapter: "tmux" },
    }),
  );
  const store = openStore(join(folder, "store.db"));
  const at = "2026-11-29T00:00:00.000Z";
  try {
    store.putEntity({ id: "project", directory, botId: "bot", createdAt: at });
    expect(
      store.activateSession(
        {
          id: "tmux-session",
          entityId: "project",
          harness: "codex-tmux",
          externalId: "tmux-id",
          startedAt: at,
          endedAt: null,
        },
        JSON.stringify({
          kind: "tmux",
          descriptor: {
            server: "test-server",
            localId: "tmux-id",
            cwd: directory,
            identity: {
              paneId: "%0",
              pid: String(process.pid),
              executable: "codex",
              startTime,
            },
            threadId: "",
            rolloutPath: "",
            cursor: 0,
            startedAt: 0,
            originator: "test",
          },
        }),
      ),
    ).toBe(true);
  } finally {
    store.close();
  }
}

it.each([true, false])(
  "terminates a verified owned tmux pane on switch only if it still exists: %s",
  async (stillOwned) => {
    const identity = await processIdentity(process.pid);
    if (!identity) throw new Error("Expected test identity");
    seedTmux(stillOwned ? identity.start : "previous-process");
    const close = vi.fn(() => Promise.resolve());
    const adapter = { ...offlineAdapter(), close };
    const terminate = vi
      .spyOn(codexHarness, "terminate")
      .mockResolvedValue(undefined);
    deps.openAdapter = vi.fn(() => Promise.resolve(adapter));
    deps.probeAgy = () => Promise.resolve();
    try {
      expect(await run(["init", "--harness", "agy", "--no-start"], deps)).toBe(
        0,
      );
      expect(terminate).toHaveBeenCalledTimes(Number(stillOwned));
      expect(close).toHaveBeenCalledTimes(Number(stillOwned));
    } finally {
      terminate.mockRestore();
    }
  },
);

it("switches when stopping the service ends the pane before the bridge does", async () => {
  const identity = await processIdentity(process.pid);
  seedTmux(identity?.start ?? "");
  deps.openAdapter = () => Promise.reject(new Error("no server running"));
  deps.probeAgy = () => Promise.resolve();
  const ends = vi.spyOn(paneProcess, "processEnds").mockResolvedValue(true);
  try {
    const args = ["init", "--harness", "agy", "--no-start"];
    expect(await run(args, deps)).toBe(0);
  } finally {
    ends.mockRestore();
  }
});
