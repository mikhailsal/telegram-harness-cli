import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  cp,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { prepareBuild } from "./release.ts";

export interface DistributionResult {
  archive: string;
  checksum: string;
}
export interface DistributionOperations {
  build: typeof prepareBuild;
  installProduction: (root: string) => void;
  readLockfile: () => Promise<unknown>;
}
function runCommand(program: string, args: string[], cwd?: string): string {
  const result = spawnSync(program, args, {
    encoding: "utf8",
    ...(cwd === undefined ? {} : { cwd }),
  });
  if (result.error || result.status !== 0)
    throw new Error(`${program} ${args[0] ?? ""} failed`);
  return result.stdout;
}
function runBuildCommand(program: string, args: string[], cwd: string): void {
  const result = spawnSync(program, args, { cwd, stdio: "inherit" });
  if (result.error || result.status !== 0)
    throw new Error(`${program} ${args[0] ?? ""} failed`);
}
function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}
/** Packages installed in the production archive must be portable. */
export function requirePortableRuntimeDependencies(lockfile: unknown): void {
  if (!isObject(lockfile) || !("packages" in lockfile))
    throw new Error("Invalid package lockfile");
  const { packages } = lockfile;
  if (!isObject(packages)) throw new Error("Invalid package lockfile");
  for (const [path, entry] of Object.entries(packages)) {
    if (!path.startsWith("node_modules/") || !isObject(entry)) continue;
    const value = entry as Record<string, unknown>;
    if (value.dev === true || value.optional === true) continue;
    if ([value.os, value.cpu, value.libc].some(Array.isArray))
      throw new Error(`Runtime dependency is platform-specific: ${path}`);
  }
}

async function hasElfHeader(path: string, header: Buffer): Promise<boolean> {
  const file = await open(path, "r");
  try {
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    return bytesRead === header.length && header.readUInt32BE() === 0x7f454c46;
  } finally {
    await file.close();
  }
}

async function requirePortableRuntimeTree(root: string): Promise<void> {
  const entries = await readdir(join(root, "node_modules"), {
    recursive: true,
    withFileTypes: true,
  });
  const header = Buffer.alloc(4);
  for (const entry of entries) {
    const path = join(entry.parentPath, entry.name);
    if (
      /^claude-agent-sdk-(?:darwin|linux|win32)-/u.test(entry.name) ||
      entry.name.endsWith(".node") ||
      (entry.isFile() && (await hasElfHeader(path, header)))
    )
      throw new Error(`Release contains a native runtime dependency: ${path}`);
  }
}
async function copyDistributionFiles(
  source: string,
  destination: string,
): Promise<void> {
  for (const name of [
    "dist",
    "skills",
    "node_modules",
    "package.json",
    "package-lock.json",
  ])
    await cp(join(source, name), join(destination, name), {
      recursive: true,
      force: false,
      verbatimSymlinks: true,
    });
}
function verifyArchive(archive: string): void {
  const entries = runCommand("tar", ["-tzf", archive]).trim().split("\n");
  const required = [
    "package/",
    "package/dist/",
    "package/skills/",
    "package/node_modules/",
    "package/.thc-release-bundle",
    "package/package.json",
    "package/package-lock.json",
  ];
  for (const name of required)
    if (!entries.includes(name))
      throw new Error(`Release archive is missing ${name}`);
  if (entries.some((name) => !name.startsWith("package/")))
    throw new Error("Release archive has an invalid package root");
}
/** Build an install-ready portable archive after the accepted tag is verified. */
export async function createDistribution(
  outputDirectory: string,
  operations: DistributionOperations = {
    build: prepareBuild,
    installProduction: (root) => {
      runBuildCommand(
        "npm",
        ["ci", "--omit=dev", "--omit=optional", "--ignore-scripts"],
        root,
      );
    },
    readLockfile: async () =>
      JSON.parse(await readFile("package-lock.json", "utf8")) as unknown,
  },
): Promise<DistributionResult> {
  requirePortableRuntimeDependencies(await operations.readLockfile());
  const build = await operations.build();
  const staging = await mkdtemp(join(tmpdir(), "thc-distribution-"));
  try {
    // The release artifact gets a fresh production-only install, not the build tree.
    await rm(join(build.root, "node_modules"), {
      recursive: true,
      force: true,
    });
    operations.installProduction(build.root);
    await requirePortableRuntimeTree(build.root);
    const packageRoot = join(staging, "package");
    await mkdir(packageRoot);
    await copyDistributionFiles(build.root, packageRoot);
    await writeFile(join(packageRoot, ".thc-release-bundle"), "");
    await mkdir(outputDirectory, { recursive: true });
    const archive = resolve(outputDirectory, "telegram-harness-cli.tar.gz");
    runCommand(
      "tar",
      [
        "--sort=name",
        "--mtime=@0",
        "--owner=0",
        "--group=0",
        "--numeric-owner",
        "-czf",
        archive,
        "package",
      ],
      staging,
    );
    verifyArchive(archive);
    const checksum = `${archive}.sha256`;
    await writeFile(
      checksum,
      `${createHash("sha256").update(readFileSync(archive)).digest("hex")}  ${basename(archive)}\n`,
    );
    return { archive, checksum };
  } finally {
    await rm(build.root, { recursive: true, force: true });
    await rm(staging, { recursive: true, force: true });
  }
}
