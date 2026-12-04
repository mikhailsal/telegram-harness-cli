import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, readdirSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { codexModes, type CodexMode } from "../src/harnesses/ids.ts";
import { createDistribution } from "./release-bundle.ts";
export {
  createDistribution,
  requirePortableRuntimeDependencies,
} from "./release-bundle.ts";
const MAX_AGE = 24 * 60 * 60 * 1000;
export interface BuildResult {
  root: string;
  artifact: string;
  node: string;
  npm: string;
}
export interface RecordContext {
  head: string;
  tree: string;
  version: string;
  fingerprint: string;
  artifact: string;
  node: string;
  npm: string;
  now: number;
}
export interface LiveRecord extends Omit<RecordContext, "now"> {
  schema: number;
  date: string;
  codex: string;
  adapters: Partial<Record<CodexMode, string>>;
  result: string;
  dirty: boolean;
  /** The pinned model ("default" for Codex's own) and reasoning effort. */
  model?: string;
  effort?: string;
}
function git(args: string[], input?: string, cwd?: string): string {
  const result = spawnSync("git", args, {
    encoding: "utf8",
    ...(cwd === undefined ? {} : { cwd }),
    ...(input === undefined ? {} : { input }),
  });
  if (result.error || result.status !== 0)
    throw new Error(`git ${args[0] ?? ""} failed`);
  return result.stdout.trim();
}
export function worktreeFingerprint(cwd = process.cwd()): string {
  const names = [
    ...new Set(
      git(
        ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        undefined,
        cwd,
      )
        .split("\0")
        .filter(Boolean),
    ),
  ].sort();
  const hash = createHash("sha256");
  for (const name of names) {
    hash.update(name).update("\0");
    try {
      const path = join(cwd, name);
      const info = lstatSync(path);
      if (info.isSymbolicLink())
        hash.update("link\0").update(readlinkSync(path));
      else if (info.isFile())
        hash
          .update(info.mode & 0o111 ? "executable\0" : "file\0")
          .update(readFileSync(path));
      else hash.update("other");
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        error.code !== "ENOENT"
      )
        throw error;
      hash.update("missing");
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}
const buildRoots = ["src/", "skills/"];
const buildFiles = new Set([
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "tsconfig.build.json",
  "scripts/build.ts",
]);
export async function copyBuildInputs(
  destination: string,
  cwd = process.cwd(),
): Promise<void> {
  const names = git(
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    undefined,
    cwd,
  )
    .split("\0")
    .filter(Boolean);
  for (const name of new Set(names)) {
    if (
      !buildFiles.has(name) &&
      !buildRoots.some((root) => name.startsWith(root))
    )
      continue;
    let info;
    try {
      info = lstatSync(join(cwd, name));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        continue;
      throw error;
    }
    if (!info.isFile()) throw new Error(`Invalid build input: ${name}`);
    const target = join(destination, name);
    await mkdir(dirname(target), { recursive: true });
    await cp(join(cwd, name), target);
  }
}
export function artifactFingerprint(root: string): string {
  const hash = createHash("sha256");
  function add(name: string): void {
    const path = join(root, name),
      info = lstatSync(path);
    hash.update(name).update("\0");
    if (info.isDirectory()) {
      hash.update("directory\0");
      for (const child of readdirSync(path).sort()) add(`${name}/${child}`);
    } else if (info.isSymbolicLink())
      hash.update("link\0").update(readlinkSync(path));
    else if (info.isFile())
      hash
        .update(info.mode & 0o111 ? "executable\0" : "file\0")
        .update(readFileSync(path));
    else throw new Error(`Invalid build artifact: ${name}`);
    hash.update("\0");
  }
  for (const name of [
    "dist",
    "skills",
    "node_modules",
    "package.json",
    "npm-shrinkwrap.json",
  ])
    add(name);
  return hash.digest("hex");
}
export const RELEASE_NPM = "11.19.1";
export interface Toolchain {
  node: string;
  npm: string;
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
  return { node: `v${pinned}`, npm: RELEASE_NPM };
}
export function requireReleaseToolchain(
  actual: Toolchain,
  pinned: Toolchain,
): void {
  if (actual.node !== pinned.node || actual.npm !== pinned.npm)
    throw new Error(
      `Release needs Node ${pinned.node} with npm ${pinned.npm} (the tag workflow's toolchain: Node from .nvmrc, npm from RELEASE_NPM in scripts/release.ts); this run has Node ${actual.node} with npm ${actual.npm}`,
    );
}
function runBuildCommand(program: string, args: string[], cwd: string): void {
  const result = spawnSync(program, args, { cwd, stdio: "inherit" });
  if (result.error || result.status !== 0)
    throw new Error(`${program} ${args[0] ?? ""} failed`);
}
/** Node and the npm that runs in `cwd`, where a directory-aware shim may pick another. */
export function toolchain(cwd?: string): Toolchain {
  const result = spawnSync("npm", ["--version"], {
    encoding: "utf8",
    ...(cwd === undefined ? {} : { cwd }),
  });
  if (result.error || result.status !== 0)
    throw new Error("npm version unavailable");
  return { node: process.version, npm: result.stdout.trim() };
}
export async function prepareBuild(): Promise<BuildResult> {
  const root = await mkdtemp(join(tmpdir(), "thc-build-"));
  try {
    await copyBuildInputs(root);
    runBuildCommand("npm", ["ci"], root);
    runBuildCommand(process.execPath, ["scripts/build.ts"], root);
    return { root, artifact: artifactFingerprint(root), ...toolchain(root) };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}
export function validateRecord(value: unknown, expected: RecordContext): void {
  if (!value || typeof value !== "object")
    throw new Error("Missing live acceptance record");
  const record = value as Partial<LiveRecord>;
  if (record.dirty !== false)
    throw new Error("Dirty live runs cannot authorize a release");
  validateAdapters(record);
  validateIdentity(record, expected);
  validateArtifact(record, expected);
  const at = typeof record.date === "string" ? Date.parse(record.date) : NaN;
  if (!Number.isFinite(at) || at > expected.now || expected.now - at > MAX_AGE)
    throw new Error("Live acceptance record is stale or dated in the future");
}
function validateAdapters(record: Partial<LiveRecord>): void {
  if (
    record.result !== "passed" ||
    !codexModes.every((mode) => record.adapters?.[mode] === "passed")
  )
    throw new Error("Both live adapters must pass");
}
function validateIdentity(
  record: Partial<LiveRecord>,
  expected: RecordContext,
): void {
  if (
    record.head !== expected.head ||
    record.tree !== expected.tree ||
    record.version !== expected.version ||
    typeof record.fingerprint !== "string" ||
    record.fingerprint !== expected.fingerprint
  )
    throw new Error("Live record does not match this commit and version");
  if (typeof record.codex !== "string" || !record.codex.trim())
    throw new Error("Missing Codex version");
}
function validateArtifact(
  record: Partial<LiveRecord>,
  expected: RecordContext,
): void {
  if (
    record.schema !== 2 ||
    !/^[a-f0-9]{64}$/.test(record.artifact ?? "") ||
    record.artifact !== expected.artifact ||
    record.node !== expected.node ||
    record.npm !== expected.npm
  )
    throw new Error(
      "Live record does not match the rebuilt artifact and toolchain",
    );
}
async function context(): Promise<
  Omit<RecordContext, "artifact" | "node" | "npm" | "now">
> {
  const pkg: unknown = JSON.parse(await readFile("package.json", "utf8"));
  if (
    !pkg ||
    typeof pkg !== "object" ||
    !("version" in pkg) ||
    typeof pkg.version !== "string" ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version)
  )
    throw new Error("Invalid package version");
  return {
    head: git(["rev-parse", "HEAD"]),
    tree: git(["rev-parse", "HEAD^{tree}"]),
    version: pkg.version,
    fingerprint: worktreeFingerprint(),
  };
}
export async function createRelease(): Promise<void> {
  const expected = await context();
  requireReleaseToolchain(toolchain(), releaseToolchain());
  if (git(["status", "--porcelain", "--untracked-files=normal"]))
    throw new Error("Release requires a clean working tree");
  const record: unknown = JSON.parse(
    await readFile(".quality/test-live.json", "utf8"),
  );
  const build = await prepareBuild();
  try {
    if (expected.fingerprint !== worktreeFingerprint())
      throw new Error("Working tree changed during build");
    validateRecord(record, { ...expected, ...build, now: Date.now() });
  } finally {
    await rm(build.root, { recursive: true, force: true });
  }
  const tag = `v${expected.version}`;
  const message = `THC-RELEASE-RECORD\n${JSON.stringify(record)}\n`;
  git(["tag", "-a", tag, "-F", "-"], message);
  console.log(`Created annotated tag ${tag}; it has not been pushed.`);
}
export async function verifyTag(tag: string): Promise<void> {
  const expected = await context();
  if (tag !== `v${expected.version}`)
    throw new Error("Tag does not match package version");
  requireReleaseToolchain(toolchain(), releaseToolchain());
  if (git(["cat-file", "-t", `refs/tags/${tag}`]) !== "tag")
    throw new Error("Release tag must be annotated");
  if (git(["rev-list", "-n", "1", tag]) !== expected.head)
    throw new Error("Tag does not point to checked-out commit");
  const annotation = git([
    "for-each-ref",
    "--format=%(contents)",
    `refs/tags/${tag}`,
  ]);
  const prefix = "THC-RELEASE-RECORD\n";
  if (!annotation.startsWith(prefix))
    throw new Error("Tag does not contain a live acceptance record");
  const tagTime =
    Number(
      git(["for-each-ref", "--format=%(taggerdate:unix)", `refs/tags/${tag}`]),
    ) * 1000;
  const build = await prepareBuild();
  try {
    if (expected.fingerprint !== worktreeFingerprint())
      throw new Error("Working tree changed during build");
    validateRecord(JSON.parse(annotation.slice(prefix.length)), {
      ...expected,
      ...build,
      now: tagTime + 999,
    });
  } finally {
    await rm(build.root, { recursive: true, force: true });
  }
  console.log("Release tag acceptance record is valid.");
}
export interface PackageOperations {
  verify: typeof verifyTag;
  bundle: typeof createDistribution;
}
export async function packageTag(
  tag: string,
  outputDirectory: string,
  operations: PackageOperations = {
    verify: verifyTag,
    bundle: createDistribution,
  },
): Promise<void> {
  await operations.verify(tag);
  const distribution = await operations.bundle(outputDirectory);
  console.log(`Staged ${distribution.archive} and ${distribution.checksum}`);
}
export function releaseNotes(changelog: string, version: string): string {
  const lines = changelog.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`## [${version}]`));
  if (start < 0) throw new Error(`CHANGELOG has no section for ${version}`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("## "));
  const notes = (end < 0 ? rest : rest.slice(0, end)).join("\n").trim();
  if (!notes) throw new Error(`CHANGELOG section for ${version} is empty`);
  return notes;
}
function printNotes(tag: string): void {
  if (!tag.startsWith("v")) throw new Error("Release tags start with v");
  let changelog: string;
  try {
    changelog = git(["show", `refs/tags/${tag}:CHANGELOG.md`]);
  } catch {
    throw new Error(`No CHANGELOG.md at tag ${tag}`);
  }
  console.log(releaseNotes(changelog, tag.slice(1)));
}
const usage =
  "Usage: node scripts/release.ts [--verify-tag TAG | --package TAG OUTPUT_DIRECTORY | --notes TAG]";
export async function releaseMain(
  args: string[] = process.argv,
): Promise<void> {
  const [option, tag, outputDirectory] = args.slice(2);
  if (args.length === 2) return createRelease();
  if (!tag) throw new Error(usage);
  if (args.length === 4) {
    if (option === "--verify-tag") return verifyTag(tag);
    if (option === "--notes") printNotes(tag);
    else throw new Error(usage);
    return;
  }
  if (args.length === 5 && outputDirectory && option === "--package")
    return packageTag(tag, outputDirectory);
  throw new Error(usage);
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await releaseMain();
  } catch (error) {
    console.error(
      `Release refused: ${error instanceof Error ? error.message : "unknown error"}`,
    );
    process.exitCode = 1;
  }
}
