import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { z } from "zod";
import {
  ClaudeCodeAdapter,
  ClaudeProcessCleanupError,
  loadClaudeSdk,
  type ClaudeOwner,
} from "../adapters/claudecode/index.js";
import {
  claudeWorkerExited,
  stopClaudeWorker,
} from "../adapters/claudecode/process.js";
import { ClaudeVersionMismatchError } from "../adapters/claudecode/result.js";
import { parseProcessIdentity, processIsAlive } from "../core/agy-attach.js";
import {
  claudeAuthCommand,
  claudeExecutable,
  ConfigurationError,
  type Config,
} from "../core/config.js";
import type { HarnessAdapter } from "../adapters/contract.js";
import { withAgent } from "../channels/index.js";
import type { Store } from "../store/index.js";
import type { HarnessContext, HarnessDefinition } from "./contract.js";
import type { HarnessTelegram, Text } from "./telegram.js";
import {
  claudeEnvironment,
  claudePolicy,
  trustedClaudeExecutable,
} from "./claude-policy.js";

export const claudeCodeInstallUrl = "https://code.claude.com/docs/en/setup";
/** The oldest version tested with the bundled SDK; an older CLI ignores options it does not know. */
export const minimumClaudeCodeVersion = "2.1.337";
const sessionKind = "claudecode-print";
const processCursor = "claudecode-process";
const startedCursor = "claudecode-started";
const descriptorSchema = z.strictObject({
  kind: z.literal("print"),
  sessionId: z.uuid(),
});
const sdkOwnerSchema = z.strictObject({
  group: z.literal(true),
  pid: z.number().int().positive(),
  start: z.string().min(1).nullable(),
  boot: z.uuid(),
  marker: z.uuid().optional(),
  scoped: z.literal(true).optional(),
});

type ProbeCommand = (
  executable: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number },
) => Promise<{ stdout: string; stderr: string }>;

async function probeClaudeCodeVersion(
  config: Config,
  cwd: string,
  env: NodeJS.ProcessEnv,
  exec: ProbeCommand = promisify(execFile),
  executable = trustedClaudeExecutable(config, cwd, env),
): Promise<string | undefined> {
  const { stdout } = await exec(executable, ["--version"], {
    cwd,
    env: claudeEnvironment(config, cwd, env),
    timeout: 5000,
  });
  return /^\s*(\d+\.\d+\.\d+(?:[-+][^\s]+)?)(?=\s|$)/u.exec(stdout)?.[1];
}

export function claudeCodeVersion(
  config: Config,
  cwd: string,
  env: NodeJS.ProcessEnv,
  exec?: ProbeCommand,
): Promise<string | undefined> {
  return probeClaudeCodeVersion(config, cwd, env, exec).catch(
    (error: unknown) => {
      if (error instanceof ConfigurationError) throw error;
      return undefined;
    },
  );
}

export function supportsClaudeCode(version: string): boolean {
  return (
    version.localeCompare(minimumClaudeCodeVersion, "en", { numeric: true }) >=
    0
  );
}

export function claudeSdkAvailable(): Promise<boolean> {
  return loadClaudeSdk().then(
    () => true,
    () => false,
  );
}

const claudeAuthStatus = z.object({
  loggedIn: z.boolean(),
  authMethod: z.string(),
  apiProvider: z.string().optional(),
  subscriptionType: z.string().nullish(),
});

function classifyClaudeLogin(status: z.infer<typeof claudeAuthStatus>) {
  if (!status.loggedIn) return "sign-in required";
  return status.authMethod === "claude.ai" &&
    status.apiProvider === "firstParty" &&
    status.subscriptionType &&
    status.subscriptionType !== "free"
    ? "ok"
    : "subscription required";
}

export async function claudeCodeLogin(
  config: Config,
  cwd: string,
  env: NodeJS.ProcessEnv,
  exec: ProbeCommand,
): Promise<
  "ok" | "sign-in required" | "subscription required" | "unavailable"
> {
  try {
    const { stdout } = await exec(
      trustedClaudeExecutable(config, cwd, env),
      ["--setting-sources", "", "auth", "status"],
      {
        cwd,
        env: claudeEnvironment(config, cwd, env),
        timeout: 5000,
      },
    );
    return classifyClaudeLogin(claudeAuthStatus.parse(JSON.parse(stdout)));
  } catch (error) {
    if (error instanceof ConfigurationError) throw error;
    return error instanceof Error && "code" in error && error.code === 1
      ? "sign-in required"
      : "unavailable";
  }
}

async function preflight(directory: string, config: Config): Promise<void> {
  claudePolicy(config, directory);
  const version = await claudeCodeVersion(config, directory, process.env);
  if (!version || !supportsClaudeCode(version))
    throw new ConfigurationError([
      {
        path: "claudecode.executable",
        message: `Use Claude Code ${minimumClaudeCodeVersion} or later (${claudeCodeInstallUrl}) and run thc doctor`,
      },
    ]);
  if (!(await claudeSdkAvailable()))
    throw new ConfigurationError([
      {
        path: "claudecode.executable",
        message:
          "Claude Agent SDK is unavailable. Reinstall THC and run thc doctor",
      },
    ]);
}

function savedClaudeOwner(store: Store) {
  const saved = store.getCursor(processCursor);
  if (!saved) return;
  const owner: unknown = JSON.parse(saved);
  if (owner && typeof owner === "object" && "group" in owner)
    return sdkOwnerSchema.parse(owner);
  return { ...parseProcessIdentity(saved), group: false as const };
}

function confirmExit(pid: number, exited: boolean, group: boolean): void {
  if (exited) return;
  throw new ClaudeProcessCleanupError(pid, { group });
}

export async function assertClaudeProcessExited(store: Store): Promise<void> {
  const owner = savedClaudeOwner(store);
  if (!owner) return;
  const exited = owner.group
    ? claudeWorkerExited(owner)
    : processIsAlive(owner).then((alive) => !alive);
  const confirmed = await exited.catch((error: unknown) => {
    throw new ClaudeProcessCleanupError(owner.pid, {
      cause: error,
      group: owner.group,
    });
  });
  confirmExit(owner.pid, confirmed, owner.group);
}

/** The CLI can open a copied store without starting a bridge. */
export async function assertWorkerDirectory(
  store: Store,
  expected: string,
): Promise<void> {
  const entity = store.getEntity(store.getCursor("entity-id") ?? "");
  if (
    !entity ||
    (await realpath(entity.directory).catch(() => undefined)) !== expected
  )
    throw new Error("The saved agent worker belongs to another folder");
}

export async function recoverClaudeOwner(
  store: Store,
  expectedDirectory?: string,
): Promise<void> {
  const owner = savedClaudeOwner(store);
  if (!owner) return;
  if (expectedDirectory !== undefined)
    await assertWorkerDirectory(store, expectedDirectory);
  if (owner.group) await stopClaudeWorker(owner);
  else await assertClaudeProcessExited(store);
}

function recordProcess(store: Store, owner: ClaudeOwner): void {
  store.setCursor(processCursor, JSON.stringify({ ...owner, group: true }));
}

async function checkLaunch(context: HarnessContext): Promise<string> {
  const { config, directory, store } = context;
  await assertClaudeProcessExited(store);
  const executable = trustedClaudeExecutable(config, directory, process.env);
  const version = await probeClaudeCodeVersion(
    config,
    directory,
    process.env,
    undefined,
    executable,
  );
  if (!version) throw new Error("Claude Code version probe failed");
  if (!supportsClaudeCode(version))
    throw new ClaudeVersionMismatchError(
      `Claude Code ${minimumClaudeCodeVersion} or later is required. Run thc doctor`,
    );
  return executable;
}

function adapter(
  context: HarnessContext,
  sessionId?: string,
): ClaudeCodeAdapter {
  const { config, directory, store } = context;
  return new ClaudeCodeAdapter({
    executable: claudeExecutable(config),
    cwd: directory,
    env: claudeEnvironment(config, directory, process.env),
    policy: claudePolicy(config, directory),
    supportsVersion: supportsClaudeCode,
    ...(sessionId ? { sessionId } : {}),
    beforeSpawn: () => checkLaunch(context),
    wasHandedOff: (id) => store.getCursor(startedCursor) === id,
    onSpawn: (owner) => {
      recordProcess(store, owner);
    },
    onHandoff: (id) => {
      store.setCursor(startedCursor, id);
    },
  });
}

function externalId(descriptor: string): string {
  return descriptorSchema.parse(JSON.parse(descriptor) as unknown).sessionId;
}
function describe(_adapter: HarnessAdapter, sessionId: string): string {
  return JSON.stringify({ kind: "print", sessionId });
}
function persist(
  adapter: HarnessAdapter,
  store: Store,
  sessionId?: string,
): void {
  if (sessionId)
    store.setCursor("adapter-descriptor", describe(adapter, sessionId));
  else if (!store.getCursor("adapter-descriptor"))
    throw new Error("Claude Code session ID is required before persistence");
}

const unsupported: Text = (strings) => strings.claudeUnsupported;
const telegram: HarnessTelegram = {
  menu: ["stop", "status", "new", "format", "help"],
  statusLabel: () => "Claude Code",
  welcome: (strings) => strings.claudeWelcome,
  queueOnly: (strings) => strings.claudeQueueOnly,
  unsupported: {
    model: unsupported,
    effort: unsupported,
    fast: unsupported,
    compact: unsupported,
  },
  failure: (strings, event, config) => {
    if (event.errorCode === "authenticationRequired")
      return strings.claudeAuth.replace("claude auth login", () =>
        claudeAuthCommand(config, "login"),
      );
    if (event.errorCode === "sessionNotFound") return strings.claudeSessionLost;
    if (event.errorCode === "versionMismatch")
      return strings.claudeVersionMismatch;
    if (event.errorCode === "processCleanupFailed")
      return withAgent(strings.cleanupFailed, "Claude Code");
    return strings.claudeFailed;
  },
};

export const claudeCodeHarness: HarnessDefinition = {
  id: "claudecode",
  displayName: "Claude Code",
  telegram,
  restartPolicy: "resume-interrupted",
  preflight,
  loginCommand: (config) => claudeAuthCommand(config, "login"),
  sessionKind: () => sessionKind,
  ownsSession: (kind) => kind === sessionKind,
  open: async (context) => {
    await recoverClaudeOwner(context.store);
    const saved = context.store.getCursor("adapter-descriptor");
    return adapter(context, saved ? externalId(saved) : undefined);
  },
  fresh: (context) => Promise.resolve(adapter(context)),
  describe,
  persist,
  externalId,
  sessionLost: () => false,
  mayStartService: () => false,
  serviceDown: () => false,
  terminate: (current) => current.close(),
  probeSearch: () =>
    Promise.reject(
      new Error("Claude Code does not support an agent search probe"),
    ),
};
