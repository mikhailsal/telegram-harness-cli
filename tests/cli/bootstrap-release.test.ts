import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const installer = resolve("install.sh");
const asset = "telegram-harness-cli.tar.gz";
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "thc-bootstrap-"));
  const pkg = join(root, "package");
  mkdirSync(join(pkg, "dist", "cli"), { recursive: true });
  mkdirSync(join(root, "bin"));
  writeFileSync(join(pkg, ".thc-release-bundle"), "");
  writeFileSync(join(pkg, "package.json"), '{"version":"0.4.0"}');
  writeFileSync(
    join(pkg, "dist", "cli", "main.js"),
    `const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const bin = join(process.env.HOME, ".local", "bin");
mkdirSync(bin, { recursive: true });
writeFileSync(join(bin, "thc"), "#!/bin/sh\\necho 'thc help'\\n", { mode: 0o700 });
console.log(JSON.stringify(process.argv.slice(2)));
`,
  );
  expect(
    spawnSync("tar", ["-czf", join(root, asset), "-C", root, "package"]).status,
  ).toBe(0);
  writeFileSync(join(root, "bin", "agy"), "#!/bin/sh\nexit 0\n", {
    mode: 0o700,
  });
  writeFileSync(join(root, "bin", "codex"), "#!/bin/sh\nexit 0\n", {
    mode: 0o700,
  });
  writeFileSync(
    join(root, "bin", "curl"),
    `#!/bin/bash
set -eu
while (($#)); do
  case "$1" in
    -o) output=$2; shift 2 ;;
    https://*) url=$1; shift ;;
    *) shift ;;
  esac
done
case "$url" in
  */main/install.sh) cat "$THC_BOOTSTRAP_SCRIPT" ;;
  */releases/latest|*/releases/tags/v0.4.0)
    cp "$THC_BOOTSTRAP_FIXTURE/release.json" "$output"
    ;;
  */releases/download/v0.4.0/telegram-harness-cli.tar.gz)
    cp "$THC_BOOTSTRAP_FIXTURE/telegram-harness-cli.tar.gz" "$output"
    ;;
  *) exit 22 ;;
esac
`,
    { mode: 0o700 },
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function release(assets: object[]): void {
  writeFileSync(
    join(root, "release.json"),
    JSON.stringify({ tag_name: "v0.4.0", assets }),
  );
}

function run(...args: string[]) {
  return spawnSync("bash", [installer, ...args], {
    cwd: root,
    encoding: "utf8",
    env: fixtureEnvironment(),
  });
}

function fixtureEnvironment(): NodeJS.ProcessEnv {
  return {
    HOME: join(root, "home"),
    PATH: `${join(root, "bin")}:${dirname(process.execPath)}:/usr/bin:/bin`,
    THC_BOOTSTRAP_FIXTURE: root,
    THC_BOOTSTRAP_SCRIPT: installer,
    THC_INSTALL_NO_TTY: "1",
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_DATA_HOME: join(root, "data"),
  };
}

it("extracts the release archive and forwards only setup options to the CLI", () => {
  const digest = createHash("sha256")
    .update(readFileSync(join(root, asset)))
    .digest("hex");
  release([{ name: asset, digest: `sha256:${digest}` }]);
  const result = run(
    "--release",
    "0.4.0",
    "--harness",
    "agy",
    "--dir",
    "other",
    "--no-start",
  );
  expect(result.stderr).toContain("preparing release v0.4.0");
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual([
    "init",
    "--harness",
    "agy",
    "--dir",
    "other",
    "--no-start",
  ]);
});

it("rejects an archive whose checksum differs before executing it", () => {
  release([{ name: asset, digest: `sha256:${"0".repeat(64)}` }]);
  const result = run("--harness", "agy");
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Checksum mismatch for v0.4.0");
});

it("requires an archive for releases that support packaged installs", () => {
  release([]);
  const result = run("--harness", "agy");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("no valid installation archive");
});

it("prints local installer help without resolving an archive", () => {
  const result = run("--harness", "agy", "--help");
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Usage: bash install.sh");
});

it("makes thc usable in the shell that ran the README command", () => {
  const digest = createHash("sha256")
    .update(readFileSync(join(root, asset)))
    .digest("hex");
  release([{ name: asset, digest: `sha256:${digest}` }]);
  const quickstart = readFileSync("README.md", "utf8")
    .split("```bash\n")[1]
    ?.split("```")[0];
  if (!quickstart) throw new Error("README is missing its Bash quickstart");
  const result = spawnSync(
    "bash",
    ["-c", `set -e\n! command -v thc\n${quickstart}\nthc --help`],
    {
      cwd: root,
      encoding: "utf8",
      env: fixtureEnvironment(),
    },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("thc help");
});
