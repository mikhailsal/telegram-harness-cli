import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { install } from "../../src/cli/install.js";
import { run } from "../../src/cli/main.js";
import { processIdentity } from "../../src/core/agy-attach.js";
import { openStore, SCHEMA_VERSION } from "../../src/store/index.js";

let root: string;
let home: string;
let directory: string;
let pkg: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "thc-install-"));
  home = join(root, "home");
  directory = join(root, "agent");
  pkg = join(root, "package");
  for (const path of [
    join(directory, ".thc"),
    join(pkg, "dist", "cli"),
    join(pkg, "skills", "telegram-history"),
    join(pkg, "node_modules"),
  ])
    mkdirSync(path, { recursive: true });
  writeFileSync(join(pkg, "package.json"), "{}");
  writeFileSync(join(pkg, "package-lock.json"), "{}");
  writeFileSync(join(pkg, "dist", "cli", "main.js"), "export {};");
  writeFileSync(
    join(pkg, "skills", "telegram-history", "SKILL.md"),
    "# History\n",
  );
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it("leaves the selected version untouched when locked dependency installation fails", async () => {
  writeFileSync(join(directory, ".thc", "version"), "1.0.0\n");
  const exec = (file: string, args: string[], options?: { cwd?: string }) => {
    expect(file).toBe("npm");
    expect(args).toEqual([
      "ci",
      "--omit=dev",
      "--omit=optional",
      "--ignore-scripts",
    ]);
    expect(
      readFileSync(join(options?.cwd ?? "", "package-lock.json"), "utf8"),
    ).toBe("{}");
    return Promise.reject(new Error("offline"));
  };
  await expect(
    install({ home, directory, packageRoot: pkg, exec }, "2.0.0"),
  ).rejects.toThrow("offline");
  expect(readFileSync(join(directory, ".thc", "version"), "utf8")).toBe(
    "1.0.0\n",
  );
  const { readdirSync } = await import("node:fs");
  expect(readdirSync(join(home, ".local", "share", "thc"))).toEqual([
    "setup-locks",
  ]);
});

it("installs bundled production dependencies offline", async () => {
  writeFileSync(join(pkg, ".thc-release-bundle"), "");
  writeFileSync(join(pkg, "node_modules", "dependency.js"), "export {};");
  const exec = () =>
    Promise.reject(new Error("a release bundle should not use npm"));
  expect(
    await install({ home, directory, packageRoot: pkg, exec }, "2.0.0"),
  ).toBe("2.0.0");
  expect(
    readFileSync(
      join(
        home,
        ".local",
        "share",
        "thc",
        "2.0.0",
        "node_modules",
        "dependency.js",
      ),
      "utf8",
    ),
  ).toBe("export {};");
});
it("refuses cross-schema rollback before altering the folder version", async () => {
  const current = new DatabaseSync(join(directory, ".thc", "store.db"));
  current.exec(`PRAGMA user_version=${String(SCHEMA_VERSION)}`);
  current.close();
  writeFileSync(join(directory, ".thc", "version"), "2.0.0\n");
  const old = join(home, ".local", "share", "thc", "1.0.0");
  mkdirSync(old, { recursive: true });
  writeFileSync(
    join(old, "version.json"),
    JSON.stringify({ version: "1.0.0", schema: SCHEMA_VERSION - 1 }),
  );
  await expect(
    install({ home, directory, packageRoot: pkg }, "2.0.0", "1.0.0"),
  ).rejects.toMatchObject({ info: { code: "E_STORE_SCHEMA_NEWER" } });
  expect(readFileSync(join(directory, ".thc", "version"), "utf8")).toBe(
    "2.0.0\n",
  );
});

function seedInstalledVersion(version: string): string {
  const installed = join(home, ".local", "share", "thc", version);
  mkdirSync(join(installed, "dist", "cli"), { recursive: true });
  writeFileSync(
    join(installed, "version.json"),
    JSON.stringify({ version, schema: SCHEMA_VERSION }),
  );
  writeFileSync(join(installed, "dist", "cli", "main.js"), "export {};");
  writeFileSync(join(installed, "package.json"), JSON.stringify({ version }));
  return installed;
}

it("selects an already installed compatible rollback version", async () => {
  seedInstalledVersion("1.0.0");
  expect(
    await install({ home, directory, packageRoot: pkg }, "2.0.0", "1.0.0"),
  ).toBe("1.0.0");
  expect(readFileSync(join(directory, ".thc", "version"), "utf8").trim()).toBe(
    "1.0.0",
  );
});

it.each(["codex", "agy"])(
  "preserves the %s config and pin if rollback cannot read the Claude override",
  async (harness) => {
    const target = "1.0.0";
    const installed = seedInstalledVersion(target);
    const harnesses = join(installed, "dist", "harnesses");
    mkdirSync(harnesses);
    writeFileSync(join(harnesses, "agy.js"), "export {};");
    const settings = join(home, ".gemini", "antigravity-cli");
    mkdirSync(settings, { recursive: true });
    writeFileSync(
      join(settings, "settings.json"),
      '{"toolPermission":"strict"}',
    );

    writeFileSync(join(pkg, "package.json"), '{"version":"2.0.0"}');
    const configPath = join(directory, ".thc", "config.json");
    const config = JSON.stringify({
      harness,
      token: { env: "THC_TEST_BOT_TOKEN" },
      allowlist: [123],
      sandbox: "read-only",
      claudecode: { executable: "/test/bin/claude" },
    });
    writeFileSync(configPath, config);
    const pin = join(directory, ".thc", "version");
    writeFileSync(pin, "2.0.0\n");
    openStore(join(directory, ".thc", "store.db")).close();

    let output = "";
    const code = await run(["init", "--to", target, "--no-start", "--json"], {
      cwd: directory,
      home,
      packageRoot: pkg,
      env: { THC_TEST_BOT_TOKEN: "123:fixture-token" },
      isTTY: false,
      stdout: (text) => {
        output += text;
      },
      stderr: () => undefined,
      exec: () => Promise.resolve({ stdout: "ok", stderr: "" }),
      probeAgy: () => Promise.resolve(),
    });
    expect(code).toBe(4);
    expect(JSON.parse(output)).toMatchObject({
      error: {
        code: "E_DEPENDENCY",
        what: "The selected CLI package does not support Claude Code",
      },
    });
    expect(readFileSync(configPath, "utf8")).toBe(config);
    expect(readFileSync(pin, "utf8")).toBe("2.0.0\n");
  },
);

async function seedBlockedClaudeSwitch(state: string, activeTurn: boolean) {
  const store = openStore(join(state, "store.db"));
  try {
    const createdAt = "2026-01-01T00:00:00Z";
    store.putEntity({ id: "project", directory, botId: "123", createdAt });
    store.setCursor("entity-id", "project");
    if (activeTurn) {
      store.createTurn({
        id: "turn",
        entityId: "project",
        source: "telegram",
        createdAt,
      });
      expect(store.transitionTurn("turn", "queued", "submitting")).toBe(true);
    } else {
      const owner = await processIdentity(process.pid);
      if (!owner) throw new Error("Cannot identify test worker");
      store.setCursor("claudecode-process", JSON.stringify(owner));
    }
  } finally {
    store.close();
  }
}

it.each([
  { reason: "an active turn", code: 3, error: "E_CONFIG" },
  { reason: "an unverified worker", code: 4, error: "E_DEPENDENCY" },
])(
  "preserves the prior version when $reason blocks a switch from Claude",
  async ({ reason, code, error }) => {
    const target = "1.0.0";
    const harnesses = join(seedInstalledVersion(target), "dist", "harnesses");
    mkdirSync(harnesses);
    writeFileSync(join(harnesses, "claudecode.js"), "export {};");
    writeFileSync(join(pkg, "package.json"), '{"version":"2.0.0"}');
    const state = join(directory, ".thc");
    const config = JSON.stringify({
      harness: "claudecode",
      token: { env: "THC_TEST_BOT_TOKEN" },
      allowlist: [123],
      sandbox: "read-only",
    });
    const configPath = join(state, "config.json");
    writeFileSync(configPath, config);
    const pin = join(state, "version");
    writeFileSync(pin, "2.0.0\n");
    await seedBlockedClaudeSwitch(state, reason === "an active turn");
    let output = "";
    const result = await run(
      ["init", "--harness", "codex", "--to", target, "--no-start", "--json"],
      {
        cwd: directory,
        home,
        packageRoot: pkg,
        env: { THC_TEST_BOT_TOKEN: "123:fixture-token" },
        isTTY: false,
        stdout: (text) => {
          output += text;
        },
        stderr: () => undefined,
        exec: () => Promise.resolve({ stdout: "ok", stderr: "" }),
      },
    );
    expect(result).toBe(code);
    expect(JSON.parse(output)).toMatchObject({ error: { code: error } });
    expect(readFileSync(configPath, "utf8")).toBe(config);
    expect(readFileSync(pin, "utf8")).toBe("2.0.0\n");
  },
);

it("backs up the current database before selecting a compatible release", async () => {
  const db = new DatabaseSync(join(directory, ".thc", "store.db"));
  db.exec(
    `CREATE TABLE witness(value TEXT); INSERT INTO witness VALUES ('kept'); PRAGMA user_version=${String(SCHEMA_VERSION)}`,
  );
  db.close();
  expect(
    await install(
      {
        home,
        directory,
        packageRoot: pkg,
        exec: () => Promise.resolve({ stdout: "", stderr: "" }),
      },
      "2.0.0",
    ),
  ).toBe("2.0.0");
  const { readdirSync } = await import("node:fs");
  const backupName = readdirSync(join(directory, ".thc")).find((name) =>
    name.startsWith("store-backup-"),
  );
  expect(backupName).toBeDefined();
  const saved = new DatabaseSync(join(directory, ".thc", backupName ?? ""), {
    readOnly: true,
  });
  try {
    expect(saved.prepare("SELECT value FROM witness").get()).toMatchObject({
      value: "kept",
    });
  } finally {
    saved.close();
  }
});
it("refuses an incomplete installed version without changing the folder", async () => {
  const old = join(home, ".local", "share", "thc", "1.0.0");
  mkdirSync(old, { recursive: true });
  writeFileSync(
    join(old, "version.json"),
    JSON.stringify({ version: "1.0.0", schema: SCHEMA_VERSION }),
  );
  await expect(
    install({ home, directory, packageRoot: pkg }, "2.0.0", "1.0.0"),
  ).rejects.toMatchObject({ info: { code: "E_DEPENDENCY" } });
  expect(() => readFileSync(join(directory, ".thc", "version"))).toThrow();
});

it("routes the shim by explicit folder and prefers a stable latest version outside folders", async () => {
  await install(
    {
      home,
      directory,
      packageRoot: pkg,
      exec: () => Promise.resolve({ stdout: "", stderr: "" }),
    },
    "2.0.0",
  );
  const share = join(home, ".local", "share", "thc");
  const other = join(share, "1.0.0", "dist", "cli");
  const prerelease = join(share, "2.0.0-beta", "dist", "cli");
  mkdirSync(other, { recursive: true });
  mkdirSync(prerelease, { recursive: true });
  writeFileSync(join(other, "main.js"), "console.log('folder-version')");
  writeFileSync(
    join(prerelease, "main.js"),
    "console.log('prerelease-version')",
  );
  writeFileSync(
    join(share, "2.0.0", "dist", "cli", "main.js"),
    "console.log('stable-version')",
  );
  writeFileSync(join(directory, ".thc", "version"), "1.0.0\n");
  const { execFileSync } = await import("node:child_process");
  const shim = join(home, ".local", "bin", "thc");
  const env = { ...process.env, HOME: home };
  expect(
    execFileSync(process.execPath, [shim, "status", "--dir", directory], {
      cwd: root,
      env,
      encoding: "utf8",
    }).trim(),
  ).toBe("folder-version");
  expect(
    execFileSync(process.execPath, [shim, "status"], {
      cwd: root,
      env,
      encoding: "utf8",
    }).trim(),
  ).toBe("stable-version");
  expect(
    execFileSync(shim, ["status", "--dir", directory], {
      cwd: root,
      env: { ...env, PATH: "" },
      encoding: "utf8",
    }).trim(),
  ).toBe("folder-version");
});
