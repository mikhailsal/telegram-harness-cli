import { cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { DatabaseSync, backup } from "node:sqlite";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { SCHEMA_VERSION } from "../store/index.js";
import type { HarnessId } from "../harnesses/ids.js";
import { CliError } from "./errors.js";
import { exists } from "./paths.js";
import { defaults, type CliDependencies } from "./context.js";
import { withSetupLock } from "./setup-lock.js";
import { shim } from "./shim.js";

export interface InstallPaths {
  home: string;
  directory: string;
  packageRoot: string;
  exec?: CliDependencies["exec"];
  requiredHarnesses?: readonly HarnessId[];
  requireAgyTmux?: boolean;
  requireCurrentSchema?: boolean;
  /** The Node the managed command runs on; defaults to the current one. */
  execPath?: string;
}
interface VersionInfo {
  version: string;
  schema: number;
}
function versionName(value: string): string {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value))
    throw new CliError(
      "E_USAGE",
      "Invalid package version",
      "thc init --help",
      2,
    );
  return value;
}
async function readVersion(path: string): Promise<VersionInfo> {
  const data: unknown = JSON.parse(await readFile(path, "utf8"));
  if (
    typeof data !== "object" ||
    !data ||
    !("version" in data) ||
    !("schema" in data) ||
    typeof data.version !== "string" ||
    typeof data.schema !== "number"
  )
    throw new CliError(
      "E_DEPENDENCY",
      "Invalid installed version metadata",
      "thc init --update",
      4,
    );
  return { version: versionName(data.version), schema: data.schema };
}
/** Whether the installed version keeps its store in this executable's schema. */
export async function sharesSchema(
  home: string,
  version: string,
): Promise<boolean> {
  const root = join(home, ".local", "share", "thc", versionName(version));
  return (
    (await readVersion(join(root, "version.json"))).schema === SCHEMA_VERSION
  );
}
async function installedSchema(directory: string): Promise<number | undefined> {
  const path = join(directory, ".thc", "store.db");
  if (!(await exists(path))) return undefined;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare("PRAGMA user_version").get() as { user_version: number })
      .user_version;
  } finally {
    db.close();
  }
}
async function snapshot(directory: string): Promise<void> {
  const path = join(directory, ".thc", "store.db");
  if (!(await exists(path))) return;
  const target = join(
    directory,
    ".thc",
    `store-backup-${String(Date.now())}-${randomUUID()}.db`,
  );
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    await backup(db, target);
  } finally {
    db.close();
  }
}
async function writeShim(home: string, execPath: string): Promise<void> {
  const directory = join(home, ".local", "bin");
  await mkdir(directory, { recursive: true });
  const path = join(directory, "thc");
  if (await exists(path)) {
    const current = await readFile(path, "utf8");
    if (!current.includes("// thc-managed-shim v1"))
      throw new CliError(
        "E_DEPENDENCY",
        "An existing thc executable is not managed by this installation",
        "Move the existing executable, then run thc init",
        4,
      );
  }
  const temp = `${path}.${randomUUID()}`;
  await writeFile(temp, shim(execPath), { mode: 0o755, flag: "wx" });
  await rename(temp, path);
}
const harnessNames = {
  agy: "Antigravity",
  claudecode: "Claude Code",
  freehand: "Freehand",
};
async function verifyPackage(
  root: string,
  { requiredHarnesses = [], requireAgyTmux }: InstallPaths,
): Promise<void> {
  for (const path of ["dist/cli/main.js", "package.json"]) {
    if (!(await exists(join(root, path))))
      throw new CliError(
        "E_DEPENDENCY",
        "Installed package is incomplete",
        "Rebuild or reinstall telegram-harness-cli",
        4,
      );
  }
  if (
    requireAgyTmux &&
    !(await exists(join(root, "dist/harnesses/agy-tmux.js")))
  )
    throw new CliError(
      "E_DEPENDENCY",
      "The selected CLI package does not support Antigravity tmux",
      "Install a build with Antigravity tmux support and run thc init --update",
      4,
    );
  // A cached build with the same version may predate a new harness.
  for (const harness of new Set(requiredHarnesses)) {
    if (
      harness === "codex" ||
      (await exists(join(root, `dist/harnesses/${harness}.js`)))
    )
      continue;
    const name = harnessNames[harness];
    throw new CliError(
      "E_DEPENDENCY",
      `The selected CLI package does not support ${name}`,
      `Run an installer that supports ${name} with --update, or select a compatible installed version with --to`,
      4,
    );
  }
}

async function installDependencies(
  paths: InstallPaths,
  temp: string,
): Promise<void> {
  if (await exists(join(paths.packageRoot, ".thc-release-bundle"))) {
    await cp(
      join(paths.packageRoot, "node_modules"),
      join(temp, "node_modules"),
      {
        recursive: true,
        verbatimSymlinks: true,
        errorOnExist: true,
        force: false,
      },
    );
    return;
  }
  await (paths.exec ?? defaults().exec)(
    "npm",
    ["ci", "--omit=dev", "--omit=optional", "--ignore-scripts"],
    { cwd: temp },
  );
}

async function installCurrent(
  paths: InstallPaths,
  version: string,
): Promise<void> {
  const root = join(paths.home, ".local", "share", "thc");
  const destination = join(root, version);
  if (await exists(destination)) {
    const current = await readVersion(join(destination, "version.json"));
    if (current.version !== version || current.schema !== SCHEMA_VERSION)
      throw new CliError(
        "E_DEPENDENCY",
        "Installed version has incompatible metadata",
        "thc init --update",
        4,
      );
    await verifyPackage(destination, paths);
    return;
  }
  await verifyPackage(paths.packageRoot, paths);
  await mkdir(root, { recursive: true });
  const temp = join(root, `.install-${randomUUID()}`);
  await mkdir(temp, { mode: 0o700 });
  try {
    for (const name of ["dist", "skills"])
      await cp(join(paths.packageRoot, name), join(temp, name), {
        recursive: true,
        errorOnExist: true,
        force: false,
      });
    await cp(
      join(paths.packageRoot, "package.json"),
      join(temp, "package.json"),
    );
    const shrinkwrap = join(paths.packageRoot, "npm-shrinkwrap.json");
    const lock = (await exists(shrinkwrap))
      ? shrinkwrap
      : join(paths.packageRoot, "package-lock.json");
    await cp(lock, join(temp, "package-lock.json"));
    await installDependencies(paths, temp);
    await writeFile(
      join(temp, "version.json"),
      JSON.stringify({ version, schema: SCHEMA_VERSION }),
      { mode: 0o600 },
    );
    await rename(temp, destination);
  } catch (error) {
    await rm(temp, { recursive: true, force: true });
    throw error;
  }
}
export async function install(
  paths: InstallPaths,
  packageVersion: string,
  target?: string,
): Promise<string> {
  const version = await prepareInstall(paths, packageVersion, target);
  await pinInstalledVersion(paths.directory, version);
  return version;
}

export async function prepareInstall(
  paths: InstallPaths,
  packageVersion: string,
  target?: string,
): Promise<string> {
  const version = versionName(target ?? packageVersion);
  const root = join(paths.home, ".local", "share", "thc");
  const existing = await installedSchema(paths.directory);
  if (existing !== undefined && existing > SCHEMA_VERSION)
    throw new CliError(
      "E_STORE_SCHEMA_NEWER",
      "Database schema is newer than this executable",
      "thc init --update",
      4,
    );
  if (target && target !== packageVersion) {
    const info = await readVersion(join(root, version, "version.json"));
    assertCompatibleSchema(
      info.schema,
      await installedSchema(paths.directory),
      paths.requireCurrentSchema,
    );
    if (info.version !== version)
      throw new CliError(
        "E_DEPENDENCY",
        "Installed version metadata does not match its directory",
        "thc init --update",
        4,
      );
    await verifyPackage(join(root, version), paths);
  } else
    await withSetupLock(paths.home, "installation", () =>
      installCurrent(paths, version),
    );
  await snapshot(paths.directory);
  await withSetupLock(paths.home, "installation", () =>
    writeShim(paths.home, paths.execPath ?? process.execPath),
  );
  return version;
}

export async function pinInstalledVersion(
  directory: string,
  version: string,
): Promise<void> {
  const state = join(directory, ".thc");
  await mkdir(state, { recursive: true, mode: 0o700 });
  const temp = join(state, `.version-${randomUUID()}`);
  try {
    await writeFile(temp, `${version}\n`, { mode: 0o600, flag: "wx" });
    await rename(temp, join(state, "version"));
  } finally {
    await rm(temp, { force: true });
  }
}

function assertCompatibleSchema(
  target: number,
  installed: number | undefined,
  requireCurrent = false,
): void {
  if (installed !== undefined && installed !== target)
    throw new CliError(
      "E_STORE_SCHEMA_NEWER",
      "Cannot roll back across database schema versions",
      "Install a version compatible with the current database",
      4,
    );
  if (requireCurrent && target !== SCHEMA_VERSION)
    throw new CliError(
      "E_USAGE",
      "--require-first-answer needs a bridge with the same database schema as this CLI",
      "thc init --update --require-first-answer",
      2,
    );
}
export async function registerFolder(
  home: string,
  directory: string,
  version: string,
): Promise<void> {
  await withSetupLock(home, "folders", () =>
    updateFolders(home, directory, version),
  );
}
async function updateFolders(
  home: string,
  directory: string,
  version: string,
): Promise<void> {
  const root = join(home, ".local", "share", "thc");
  await mkdir(root, { recursive: true });
  const target = join(root, "folders");
  let rows: Record<string, string> = {};
  if (await exists(target)) {
    const parsed: unknown = JSON.parse(await readFile(target, "utf8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
      rows = Object.fromEntries(
        Object.entries(parsed).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      );
  }
  rows[directory] = version;
  const temp = `${target}.${randomUUID()}`;
  await writeFile(temp, JSON.stringify(rows), { mode: 0o600, flag: "wx" });
  await rename(temp, target);
}
