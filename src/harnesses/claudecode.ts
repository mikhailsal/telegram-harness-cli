import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import {
  claudeGroupExited,
  ClaudeCodeAdapter,
  ClaudeProcessCleanupError,
  ClaudeVersionMismatchError,
  loadClaudeSdk,
  stopClaudeGroup,
  type ClaudeOwner,
  type ClaudePolicy,
} from "../adapters/claudecode/index.js";
import { parseProcessIdentity, processIsAlive } from "../core/agy-attach.js";
import {
  claudeAuthCommand,
  claudeExecutable,
  ConfigurationError,
  withoutBotToken,
  type Config,
} from "../core/config.js";
import type { HarnessAdapter } from "../adapters/contract.js";
import type { Store } from "../store/index.js";
import type { HarnessContext, HarnessDefinition } from "./contract.js";

export const claudeCodeInstallUrl = "https://code.claude.com/docs/en/setup";
export const supportedClaudeCodeVersion = "2.1.337";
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
});

export function claudeEnvironment(
  config: Config,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const child = withoutBotToken(config.token, env);
  // The bridge owns an independent Claude process and session.
  delete child.CLAUDECODE;
  delete child.CLAUDE_CODE_RESUME_INTERRUPTED_TURN;
  delete child.CLAUDE_CODE_RESUME_REASON;
  child.DISABLE_AUTOUPDATER = "1";
  return child;
}

export function claudePolicy(config: Config, cwd: string): ClaudePolicy {
  const extraArgs = { "disable-slash-commands": null };
  if (config.sandbox === "danger-full-access")
    return {
      extraArgs,
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      settingSources: ["user", "project", "local"],
    };

  const tools = ["Read", "Glob", "Grep"];
  const deny = ["Edit(./.thc/**)"];
  if ("file" in config.token) {
    const path = resolve(cwd, config.token.file);
    for (const target of new Set([path, realpathSync(path)]))
      deny.push(`Read(/${target})`, `Edit(/${target})`);
  }
  if (config.sandbox === "workspace-write")
    tools.push("Edit", "Write", "AskUserQuestion");
  return {
    extraArgs: { ...extraArgs, restricted: null },
    strictMcpConfig: true,
    disallowedTools: ["mcp__*"],
    tools,
    permissionMode: config.sandbox === "read-only" ? "dontAsk" : "acceptEdits",
    settingSources: [],
    settings: { permissions: { deny } },
  };
}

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
): Promise<string | undefined> {
  const { stdout } = await exec(claudeExecutable(config), ["--version"], {
    cwd,
    env: claudeEnvironment(config, env),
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
  return probeClaudeCodeVersion(config, cwd, env, exec).catch(() => undefined);
}

export function supportsClaudeCode(version: string): boolean {
  return version === supportedClaudeCodeVersion;
}

export function claudeSdkAvailable(): Promise<boolean> {
  return loadClaudeSdk().then(
    () => true,
    () => false,
  );
}

export async function claudeCodeLogin(
  config: Config,
  cwd: string,
  env: NodeJS.ProcessEnv,
  exec: ProbeCommand,
): Promise<"ok" | "sign-in required" | "unavailable"> {
  try {
    await exec(claudeExecutable(config), ["auth", "status"], {
      cwd,
      env: claudeEnvironment(config, env),
      timeout: 5000,
    });
    return "ok";
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === 1
      ? "sign-in required"
      : "unavailable";
  }
}

async function preflight(directory: string, config: Config): Promise<void> {
  const version = await claudeCodeVersion(config, directory, process.env);
  if (!version || !supportsClaudeCode(version))
    throw new ConfigurationError([
      {
        path: "claudecode.executable",
        message: `Use Claude Code ${supportedClaudeCodeVersion} (${claudeCodeInstallUrl}) and run thc doctor`,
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
  const sdk = sdkOwnerSchema.safeParse(JSON.parse(saved) as unknown);
  return sdk.success
    ? sdk.data
    : { ...parseProcessIdentity(saved), group: false as const };
}

function confirmExit(pid: number, exited: boolean, group: boolean): void {
  if (exited) return;
  throw new ClaudeProcessCleanupError(pid, { group });
}

export async function assertClaudeProcessExited(store: Store): Promise<void> {
  const owner = savedClaudeOwner(store);
  if (!owner) return;
  const exited = owner.group
    ? claudeGroupExited(owner)
    : processIsAlive(owner).then((alive) => !alive);
  const confirmed = await exited.catch((error: unknown) => {
    throw new ClaudeProcessCleanupError(owner.pid, {
      cause: error,
      group: owner.group,
    });
  });
  confirmExit(owner.pid, confirmed, owner.group);
}

async function recoverClaudeOwner(store: Store): Promise<void> {
  const owner = savedClaudeOwner(store);
  if (owner?.group) await stopClaudeGroup(owner);
  else await assertClaudeProcessExited(store);
}

function recordProcess(store: Store, owner: ClaudeOwner): void {
  store.setCursor(processCursor, JSON.stringify({ ...owner, group: true }));
}

async function checkLaunch(context: HarnessContext): Promise<void> {
  const { config, directory, store } = context;
  await assertClaudeProcessExited(store);
  const version = await probeClaudeCodeVersion(config, directory, process.env);
  if (!version) throw new Error("Claude Code version probe failed");
  if (!supportsClaudeCode(version))
    throw new ClaudeVersionMismatchError(
      `Claude Code ${supportedClaudeCodeVersion} is required. Run thc doctor`,
    );
}

function adapter(
  context: HarnessContext,
  sessionId?: string,
): ClaudeCodeAdapter {
  const { config, directory, store } = context;
  return new ClaudeCodeAdapter({
    executable: claudeExecutable(config),
    cwd: directory,
    env: claudeEnvironment(config, process.env),
    policy: claudePolicy(config, directory),
    version: supportedClaudeCodeVersion,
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

export const claudeCodeHarness: HarnessDefinition = {
  id: "claudecode",
  displayName: "Claude Code",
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
