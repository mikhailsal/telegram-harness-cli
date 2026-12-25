import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import {
  AcpAdapter,
  type AcpAdapterOptions,
} from "../adapters/agy-acp/index.js";
import type { AcpApprovalRequest } from "../adapters/agy-acp/requests.js";
import { initializeAcp } from "../adapters/agy-acp/session.js";
import { AcpRpcError, AcpTransport } from "../adapters/agy-acp/transport.js";
import type { HarnessAdapter } from "../adapters/contract.js";
import { ConfigurationError, type Config } from "../core/config.js";
import type { Store } from "../store/index.js";
import type {
  HarnessContext,
  HarnessDefinition,
  SearchProbeResult,
} from "./contract.js";
import { agyTelegram } from "./telegram.js";

const descriptorSchema = z.strictObject({
  kind: z.literal("acp"),
  sessionId: z.string().min(1),
});
const settingsSchema = z.looseObject({ toolPermission: z.string().optional() });
const processSchema = z.strictObject({
  pid: z.number().int().positive(),
  startTime: z.string().min(1),
});
const sessionKinds = new Set(["agy-acp"]);

export const agyInstallUrl = "https://antigravity.google/docs/cli";
const agySettingsName = "settings.json";
export const agyProcessCursor = "agy-process";
const previousAgyProcessCursor = "agy-process-previous";

export interface AgySettings {
  toolPermission?: string;
}
export interface AgySafety {
  args: string[];
  network: "open";
  autoApprove: boolean;
  allowTool: (tool: AcpApprovalRequest["tool"]) => Promise<boolean>;
}
export interface AgyProbeOptions {
  executable: string;
  directory: string;
  env: NodeJS.ProcessEnv;
  args?: readonly string[];
  stderrPath?: string;
  botTokenEnv?: string;
}

/** The shared-store settings file documented by the M0 spike. */
export function agySettingsPath(home = homedir()): string {
  return join(home, ".gemini", "antigravity-cli", agySettingsName);
}

export async function readAgySettings(
  path = agySettingsPath(),
): Promise<AgySettings> {
  try {
    const parsed = settingsSchema.parse(
      JSON.parse(await readFile(path, "utf8")) as unknown,
    );
    return parsed.toolPermission === undefined
      ? {}
      : { toolPermission: parsed.toolPermission };
  } catch (error) {
    if (isMissing(error)) return {};
    throw new Error(`Cannot read agy settings at ${path}`, {
      cause: error,
    });
  }
}

export function agyAutoApproves(settings: AgySettings): boolean {
  return settings.toolPermission === "always-proceed";
}

export function agySafety(
  config: Config,
  directory: string,
  settings: AgySettings = {},
): AgySafety {
  const autoApprove = agyAutoApproves(settings);
  if (
    config.sandbox !== "danger-full-access" &&
    settings.toolPermission !== "strict"
  )
    throw new Error(
      'Antigravity restricted modes require toolPermission: "strict" in the default agy settings.json',
    );
  const args = config.sandbox === "read-only" ? ["--sandbox"] : [];
  return {
    args,
    network: "open",
    autoApprove,
    allowTool: async (tool) => {
      if (
        config.sandbox !== "danger-full-access" &&
        tool.kind === "switch_mode"
      )
        return false;
      if (config.sandbox === "read-only")
        return !hasWriteLocations(tool) && !isBypassSandbox(tool);
      if (config.sandbox === "workspace-write" && hasWriteLocations(tool))
        return locationsStayInProject(tool.locations, directory);
      return true;
    },
  };
}

/** TUI flags are distinct from ACP: only the TUI accepts `--mode auto`. */
export function agyTuiArgs(config: Config): string[] {
  if (config.sandbox === "read-only") return ["--sandbox"];
  if (config.sandbox === "danger-full-access") return ["--mode", "auto"];
  return [];
}

/** Starts an ACP child only long enough to verify its initialize handshake. */
export async function probeAgyAcp(options: AgyProbeOptions): Promise<void> {
  const stderrPath =
    options.stderrPath ??
    join(options.directory, ".thc", "log", "agy-acp-probe.stderr.log");
  await mkdir(dirname(stderrPath), { recursive: true, mode: 0o700 });
  const env = Object.fromEntries(
    Object.entries(options.env).filter(([key]) => key !== options.botTokenEnv),
  );
  const transport = new AcpTransport(
    {
      executable: options.executable,
      args: ["acp", "--disable-telemetry", ...(options.args ?? [])],
      cwd: options.directory,
      env,
      stderrPath,
    },
    () => undefined,
    () => undefined,
  );
  try {
    await transport.start();
    await initializeAcp(transport);
  } finally {
    await transport.close();
  }
}

/** Refuses to attach/recover while the recorded ACP child could still be live. */
export async function assertAgyProcessExited(store: Store): Promise<void> {
  for (const cursor of [agyProcessCursor, previousAgyProcessCursor] as const) {
    const saved = savedProcess(store, cursor);
    if (saved && (await processIsLive(saved)))
      throw new Error(
        "A recorded agy ACP process is still running; stop it before attaching or recovering",
      );
  }
}

/** Records at most the active and one rotating ACP child, never losing a live identity. */
export async function recordAgyProcess(
  store: Store,
  pid: number,
): Promise<void> {
  const startTime = await linuxProcessStartTime(pid);
  if (!startTime) throw new Error("Cannot record the agy ACP process identity");
  const previous = savedProcess(store, previousAgyProcessCursor);
  if (previous && (await processIsLive(previous)))
    throw new Error("A previous agy ACP process is still running");
  const current = savedProcess(store, agyProcessCursor);
  if (current)
    store.setCursor(previousAgyProcessCursor, JSON.stringify(current));
  store.setCursor(agyProcessCursor, JSON.stringify({ pid, startTime }));
}

async function adapter(
  context: HarnessContext,
  sessionId?: string,
  settingsPath = agySettingsPath(),
): Promise<AcpAdapter> {
  const safety = await checkedSafety(
    context.directory,
    context.config,
    settingsPath,
  );
  const logDirectory = join(context.directory, ".thc", "log");
  await mkdir(logDirectory, { recursive: true, mode: 0o700 });
  const tokenEnv =
    "env" in context.config.token ? context.config.token.env : undefined;
  const options: AcpAdapterOptions = {
    executable: context.config.agy.executable,
    cwd: context.directory,
    env: process.env,
    stderrPath: join(logDirectory, "agy-acp.stderr.log"),
    args: safety.args,
    mode: context.config.sandbox === "danger-full-access" ? "auto" : "default",
    allowTool: safety.allowTool,
    onSpawn: (pid) => recordAgyProcess(context.store, pid),
    ...(sessionId ? { sessionId } : {}),
    ...(tokenEnv ? { botTokenEnv: tokenEnv } : {}),
  };
  return new AcpAdapter(options);
}

async function checkedSafety(
  directory: string,
  config: Config,
  path?: string,
): Promise<AgySafety> {
  try {
    return agySafety(config, directory, await readAgySettings(path));
  } catch (error) {
    throw new ConfigurationError([
      {
        path: "sandbox",
        message:
          error instanceof Error
            ? error.message
            : "Cannot confirm agy tool policy",
      },
    ]);
  }
}

function parseDescriptor(raw: string) {
  return descriptorSchema.parse(JSON.parse(raw) as unknown);
}
export async function openAgyAdapter(
  context: HarnessContext,
  settingsPath?: string,
): Promise<HarnessAdapter> {
  await assertAgyProcessExited(context.store);
  const raw = context.store.getCursor("adapter-descriptor");
  const saved = raw ? parseDescriptor(raw) : undefined;
  return adapter(context, saved?.sessionId, settingsPath);
}
async function fresh(context: HarnessContext): Promise<HarnessAdapter> {
  return adapter(context);
}

export const agyHarness: HarnessDefinition = {
  id: "agy",
  displayName: "Antigravity",
  telegram: agyTelegram,
  restartPolicy: "resume-interrupted",
  preflight: checkedSafety,
  loginCommand: (config) => `${config.agy.executable} acp --login`,
  sessionKind: () => "agy-acp",
  ownsSession: (kind) => sessionKinds.has(kind),
  open: openAgyAdapter,
  fresh,
  describe: (_adapter, sessionId) => JSON.stringify({ kind: "acp", sessionId }),
  persist: (_adapter, store, sessionId) => {
    if (!sessionId && !store.getCursor("adapter-descriptor"))
      throw new Error("ACP session id is required before persistence");
    if (sessionId)
      store.setCursor(
        "adapter-descriptor",
        JSON.stringify({ kind: "acp", sessionId }),
      );
  },
  externalId: (descriptor) => parseDescriptor(descriptor).sessionId,
  sessionLost: (error, externalId) =>
    error instanceof AcpRpcError &&
    error.code === -32002 &&
    error.message === `Session not found: ${externalId}`,
  mayStartService: () => false,
  serviceDown: () => false,
  terminate: async (adapter) => {
    await adapter.close();
  },
  probeSearch: (): Promise<SearchProbeResult> =>
    Promise.reject(
      new Error(
        "This adapter cannot execute a search probe inside the agent context",
      ),
    ),
};

function mutatesFiles(kind: AcpApprovalRequest["tool"]["kind"]): boolean {
  return kind === "edit" || kind === "delete" || kind === "move";
}
function hasWriteLocations(tool: AcpApprovalRequest["tool"]): boolean {
  return (
    mutatesFiles(tool.kind) ||
    (tool.kind === "other" && tool.locations.length > 0)
  );
}
function isBypassSandbox(tool: AcpApprovalRequest["tool"]): boolean {
  return (
    tool.rawInput?.BypassSandbox === true ||
    /bypass\s*sandbox/iu.test(`${tool.name ?? ""}\n${tool.title ?? ""}`)
  );
}
function savedProcess(
  store: Store,
  cursor: typeof agyProcessCursor | typeof previousAgyProcessCursor,
): z.infer<typeof processSchema> | undefined {
  const raw = store.getCursor(cursor);
  if (!raw) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new Error("Saved agy process identity is invalid", { cause: error });
  }
  const result = processSchema.safeParse(parsed);
  if (!result.success) throw new Error("Saved agy process identity is invalid");
  return result.data;
}
async function processIsLive(
  process: z.infer<typeof processSchema>,
): Promise<boolean> {
  return (await linuxProcessStartTime(process.pid)) === process.startTime;
}
async function locationsStayInProject(
  locations: AcpApprovalRequest["tool"]["locations"],
  directory: string,
): Promise<boolean> {
  if (!locations.length) return false;
  const root = await realpath(directory);
  const state = join(root, ".thc");
  for (const { path } of locations) {
    // Resolving .. lexically can hide traversal through a symlink.
    if (path.split(sep).includes("..")) return false;
    const candidate = isAbsolute(path) ? resolve(path) : resolve(root, path);
    if (inside(state, candidate)) return false;
    const actual = await realpathExistingAncestor(candidate);
    if (!actual || !inside(root, actual) || inside(state, actual)) return false;
  }
  return true;
}
async function realpathExistingAncestor(
  path: string,
): Promise<string | undefined> {
  let current = path;
  for (;;) {
    try {
      return await realpath(current);
    } catch (error) {
      if (!isMissing(error)) throw error;
      const entry = await lstat(current).catch((failure: unknown) => {
        if (!isMissing(failure)) throw failure;
      });
      // An edit can create the target of a dangling link outside the project.
      if (entry?.isSymbolicLink()) return;
      const parent = dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
}
function inside(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}
async function linuxProcessStartTime(pid: number): Promise<string | undefined> {
  try {
    const stat = await readFile(`/proc/${String(pid)}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    const startTime = stat
      .slice(close + 2)
      .trim()
      .split(/\s+/u)[19];
    if (!startTime) throw new Error("Cannot read the agy process start time");
    return startTime;
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
}
function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}
