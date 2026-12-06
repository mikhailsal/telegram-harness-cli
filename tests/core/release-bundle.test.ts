import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  createDistribution,
  requirePortableRuntimeDependencies,
} from "../../scripts/release-bundle.ts";

it("allows one archive only when locked runtime dependencies are portable", () => {
  expect(() => {
    requirePortableRuntimeDependencies({
      packages: {
        "": { name: "telegram-harness-cli" },
        "node_modules/runtime": { version: "1.0.0" },
        "node_modules/build-tool": {
          version: "1.0.0",
          dev: true,
          os: ["linux"],
        },
      },
    });
  }).not.toThrow();
  expect(() => {
    requirePortableRuntimeDependencies({
      packages: {
        "node_modules/runtime": { version: "1.0.0", cpu: ["arm64"] },
      },
    });
  }).toThrow("Runtime dependency is platform-specific: node_modules/runtime");
});

async function createBundleFixture(): Promise<{
  root: string;
  output: string;
  cleanup: () => Promise<void>;
}> {
  const { mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const root = await mkdtemp(join(tmpdir(), "thc-bundle-input-"));
  const output = await mkdtemp(join(tmpdir(), "thc-bundle-output-"));
  for (const directory of ["dist", "skills", "node_modules/development"])
    await mkdir(join(root, directory), { recursive: true });
  await Promise.all([
    writeFile(join(root, "dist/main.js"), "ready"),
    writeFile(join(root, "skills/SKILL.md"), "skill"),
    writeFile(join(root, "node_modules/development/file"), "dev"),
    writeFile(join(root, "package.json"), '{"name":"fixture"}'),
    writeFile(
      join(root, "package-lock.json"),
      JSON.stringify({
        packages: { "": {}, "node_modules/runtime": { version: "1.0.0" } },
      }),
    ),
  ]);
  return {
    root,
    output,
    cleanup: () =>
      Promise.all([
        rm(root, { recursive: true, force: true }),
        rm(output, { recursive: true, force: true }),
      ]).then(() => undefined),
  };
}

it("bundles one production-only package root with a verified checksum", async () => {
  const fixture = await createBundleFixture();
  const lockfile = {
    packages: { "": {}, "node_modules/runtime": { version: "1.0.0" } },
  };
  try {
    const distribution = await createDistribution(fixture.output, {
      build: () =>
        Promise.resolve({
          root: fixture.root,
          artifact: "a".repeat(64),
          node: "v24",
          npm: "11",
          platform: "linux",
          arch: "x64",
        }),
      installProduction: (root) => {
        const result = spawnSync(
          process.execPath,
          [
            "-e",
            "require('node:fs').mkdirSync('node_modules/runtime',{recursive:true}); require('node:fs').writeFileSync('node_modules/runtime/file','runtime')",
          ],
          { cwd: root },
        );
        if (result.status !== 0) throw new Error("fixture install failed");
      },
      readLockfile: () => Promise.resolve(lockfile),
    });
    const entries = spawnSync("tar", ["-tzf", distribution.archive], {
      encoding: "utf8",
    }).stdout.split("\n");
    expect(entries).toContain("package/.thc-release-bundle");
    expect(entries).toContain("package/node_modules/runtime/file");
    expect(entries).not.toContain("package/node_modules/development/file");
    const { readFile } = await import("node:fs/promises");
    expect(await readFile(distribution.checksum, "utf8")).toMatch(
      /^[a-f0-9]{64} {2}telegram-harness-cli\.tar\.gz\n$/,
    );
    expect(
      spawnSync("sha256sum", ["--check", distribution.checksum], {
        cwd: fixture.output,
      }).status,
    ).toBe(0);
  } finally {
    await fixture.cleanup();
  }
});
