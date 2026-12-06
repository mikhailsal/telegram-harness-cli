import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const RELEASE_NPM = "11.19.1";
export interface Toolchain {
  node: string;
  npm: string;
  platform: string;
  arch: string;
}

export function releaseToolchain(cwd = process.cwd()): Toolchain {
  let pinned: string;
  try {
    pinned = readFileSync(join(cwd, ".nvmrc"), "utf8").trim();
  } catch {
    throw new Error("Release needs an exact Node version in .nvmrc");
  }
  if (!/^\d+\.\d+\.\d+$/.test(pinned))
    throw new Error("Release needs an exact Node version in .nvmrc");
  // Match the ubuntu-24.04 runner in .github/workflows/release.yml.
  return {
    node: `v${pinned}`,
    npm: RELEASE_NPM,
    platform: "linux",
    arch: "x64",
  };
}

export function matchesToolchain(
  actual: Partial<Toolchain>,
  expected: Toolchain,
): boolean {
  return (
    actual.node === expected.node &&
    actual.npm === expected.npm &&
    actual.platform === expected.platform &&
    actual.arch === expected.arch
  );
}

export function requireReleaseToolchain(
  actual: Toolchain,
  pinned: Toolchain,
): void {
  if (!matchesToolchain(actual, pinned))
    throw new Error(
      `Release needs Node ${pinned.node} with npm ${pinned.npm} on ${pinned.platform}/${pinned.arch} to match the tag workflow. This run has Node ${actual.node} with npm ${actual.npm} on ${actual.platform}/${actual.arch}`,
    );
}

/** Read npm in the build directory, where a directory-aware shim may pick another. */
export function toolchain(cwd?: string): Toolchain {
  const result = spawnSync("npm", ["--version"], {
    encoding: "utf8",
    ...(cwd === undefined ? {} : { cwd }),
  });
  if (result.error || result.status !== 0)
    throw new Error("npm version unavailable");
  return {
    node: process.version,
    npm: result.stdout.trim(),
    platform: process.platform,
    arch: process.arch,
  };
}
