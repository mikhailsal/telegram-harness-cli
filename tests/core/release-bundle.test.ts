import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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
        "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64": {
          version: "0.3.337",
          optional: true,
          os: ["linux"],
          cpu: ["x64"],
          libc: ["glibc"],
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

it("keeps the locked application runtime portable with the SDK", async () => {
  const lockfile: unknown = JSON.parse(
    await readFile(new URL("../../package-lock.json", import.meta.url), "utf8"),
  );
  expect(() => {
    requirePortableRuntimeDependencies(lockfile);
  }).not.toThrow();
});

async function createBundleFixture(): Promise<{
  root: string;
  output: string;
  cleanup: () => Promise<void>;
}> {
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

function fixtureDistribution(
  fixture: { root: string; output: string },
  installProduction: (root: string) => void,
) {
  return createDistribution(fixture.output, {
    build: () =>
      Promise.resolve({
        root: fixture.root,
        artifact: "a".repeat(64),
        node: "v24",
        npm: "11",
        platform: "linux",
        arch: "x64",
      }),
    installProduction,
    readLockfile: () =>
      Promise.resolve({
        packages: { "": {}, "node_modules/runtime": { version: "1.0.0" } },
      }),
  });
}

it("bundles one production-only package root with a verified checksum", async () => {
  const fixture = await createBundleFixture();
  try {
    const distribution = await fixtureDistribution(fixture, (root) => {
      const runtime = join(root, "node_modules", "runtime");
      mkdirSync(runtime, { recursive: true });
      writeFileSync(join(runtime, "file"), "runtime");
    });
    const entries = spawnSync("tar", ["-tzf", distribution.archive], {
      encoding: "utf8",
    }).stdout.split("\n");
    expect(entries).toContain("package/.thc-release-bundle");
    expect(entries).toContain("package/node_modules/runtime/file");
    expect(entries).not.toContain("package/node_modules/development/file");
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

it.each([
  ["@anthropic-ai/claude-agent-sdk-linux-x64", "README.md", "native package"],
  ["runtime", "addon.node", "native addon"],
  ["runtime", "worker", Buffer.from([0x7f, 0x45, 0x4c, 0x46])],
] as const)(
  "rejects native archive content in %s/%s",
  async (name, file, contents) => {
    const fixture = await createBundleFixture();
    try {
      await expect(
        fixtureDistribution(fixture, (root) => {
          const directory = join(root, "node_modules", name);
          mkdirSync(directory, { recursive: true });
          writeFileSync(join(directory, file), contents);
        }),
      ).rejects.toThrow("Release contains a native runtime dependency:");
    } finally {
      await fixture.cleanup();
    }
  },
);
