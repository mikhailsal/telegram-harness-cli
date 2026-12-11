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
import { run } from "../../src/cli/main.js";
import { openStore, SCHEMA_VERSION } from "../../src/store/index.js";

let root: string;
let home: string;
let directory: string;
let pkg: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "thc-install-agy-tmux-"));
  home = join(root, "home");
  directory = join(root, "agent");
  pkg = join(root, "package");
  mkdirSync(join(directory, ".thc"), { recursive: true });
  mkdirSync(pkg);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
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

it.each(["codex", "acp"])(
  "rejects an older build before switching from agy-tmux to %s",
  async (mode) => {
    const target = "1.0.0";
    const harnesses = join(seedInstalledVersion(target), "dist", "harnesses");
    mkdirSync(harnesses);
    writeFileSync(join(harnesses, "agy.js"), "export {};");
    writeFileSync(join(pkg, "package.json"), '{"version":"2.0.0"}');
    const configPath = join(directory, ".thc", "config.json");
    const config = JSON.stringify({
      harness: "agy",
      agy: { adapter: "tmux" },
      token: { env: "THC_TEST_BOT_TOKEN" },
      allowlist: [123],
      sandbox: "danger-full-access",
    });
    writeFileSync(configPath, config);
    const pin = join(directory, ".thc", "version");
    writeFileSync(pin, "2.0.0\n");
    openStore(join(directory, ".thc", "store.db")).close();
    const change =
      mode === "codex" ? ["--harness", "codex"] : ["--agy-adapter", "acp"];
    let output = "";
    const code = await run(
      ["init", ...change, "--to", target, "--no-start", "--json"],
      {
        cwd: directory,
        home,
        packageRoot: pkg,
        isTTY: false,
        env: { THC_TEST_BOT_TOKEN: "123:fixture-token" },
        stdout: (text) => {
          output += text;
        },
        stderr: () => undefined,
        exec: () => Promise.resolve({ stdout: "ok", stderr: "" }),
        probeAgy: () => Promise.resolve(),
      },
    );
    expect(code).toBe(4);
    expect(JSON.parse(output)).toMatchObject({
      error: {
        code: "E_DEPENDENCY",
        what: "The selected CLI package does not support Antigravity tmux",
      },
    });
    expect(readFileSync(configPath, "utf8")).toBe(config);
    expect(readFileSync(pin, "utf8")).toBe("2.0.0\n");
  },
);
