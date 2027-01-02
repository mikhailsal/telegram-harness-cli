import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { z } from "zod";
import {
  forcedCompactionSchema,
  restoreCompaction,
} from "../adapters/freehand/compaction.js";
import {
  freehandHome,
  freehandModelSource,
  readFreehandModels,
} from "../adapters/freehand/files.js";
import {
  FreehandAdapter,
  type FreehandSession,
} from "../adapters/freehand/index.js";
import {
  assertFreehandExited,
  stopFreehandWorker,
  type FreehandOwner,
} from "../adapters/freehand/worker.js";
import type { HarnessAdapter, HarnessModel } from "../adapters/contract.js";
import { withAgent } from "../channels/index.js";
import {
  ConfigurationError,
  freehandExecutable,
  freehandLoginCommand,
  withoutBotToken,
  type Config,
} from "../core/config.js";
import type { Store } from "../store/index.js";
import { assertWorkerDirectory } from "./claudecode.js";
import type { HarnessContext, HarnessDefinition } from "./contract.js";
import {
  freehandInstallUrl,
  freehandVersion,
  minimumFreehandVersion,
  supportsFreehand,
} from "./freehand-checks.js";
import type { HarnessTelegram } from "./telegram.js";

const sessionKind = "freehand-print";
const processCursor = "freehand-process";
const sessionCursor = "freehand-session";
const compactionCursor = "freehand-compaction";
export const freehandSandboxHint =
  "Freehand has no sandbox of its own. Use --sandbox danger-full-access";

const descriptorSchema = z.strictObject({
  kind: z.literal("print"),
  sessionId: z.uuid(),
});
const sessionSchema = z.strictObject({
  sessionId: z.uuid(),
  id: z.string().min(1),
  path: z.string().min(1),
});
const ownerSchema = z.strictObject({
  pid: z.number().int().positive(),
  start: z.string().min(1).nullable(),
  boot: z.uuid(),
  marker: z.string().startsWith("freehand-").optional(),
  scoped: z.literal(true).optional(),
});

async function preflight(directory: string, config: Config): Promise<void> {
  if (config.sandbox !== "danger-full-access")
    throw new ConfigurationError([
      { path: "sandbox", message: freehandSandboxHint },
    ]);
  const version = await freehandVersion({
    config,
    directory,
    env: process.env,
  });
  if (!version || !supportsFreehand(version))
    throw new ConfigurationError([
      {
        path: "freehand.executable",
        message: `Use Freehand ${minimumFreehandVersion} or later (${freehandInstallUrl}) and run thc doctor`,
      },
    ]);
}

function saved<T>(store: Store, cursor: string, schema: z.ZodType<T>) {
  const value = store.getCursor(cursor);
  return value ? schema.parse(JSON.parse(value)) : undefined;
}

function savedOwner(store: Store): FreehandOwner | undefined {
  return saved(store, processCursor, ownerSchema);
}

export async function assertFreehandProcessExited(store: Store): Promise<void> {
  const owner = savedOwner(store);
  if (owner) await assertFreehandExited(owner);
}

async function restoreSavedCompaction(store: Store): Promise<void> {
  const forced = saved(store, compactionCursor, forcedCompactionSchema);
  if (!forced) return;
  if (forced.restored) {
    // Only a second look, perhaps at an older conversation. An unreadable file
    // there must not hold up this one.
    await restoreCompaction(forced).catch(() => undefined);
    return;
  }
  await restoreCompaction(forced);
  store.setCursor(
    compactionCursor,
    JSON.stringify({ ...forced, restored: true }),
  );
}

/** Ends what a crashed or killed bridge left behind. */
export async function recoverFreehandOwner(store: Store): Promise<void> {
  const owner = savedOwner(store);
  if (owner) {
    await stopFreehandWorker(owner);
    store.setCursor(processCursor, "");
  }
  await restoreSavedCompaction(store);
}

/** The same after `thc stop`, which opens the store only for reading. The
 * records stay, and the next start finds nothing left to do for them. */
export async function recoverStoppedFreehand(
  store: Store,
  directory: string,
): Promise<void> {
  const owner = savedOwner(store);
  const record = saved(store, compactionCursor, forcedCompactionSchema);
  // A leftover process means the run did not end with its own last check.
  const forced = owner || !record?.restored ? record : undefined;
  if (!owner && !forced) return;
  await assertWorkerDirectory(store, directory);
  if (owner) await stopFreehandWorker(owner);
  if (forced) await restoreCompaction(forced);
}

/** Asks the service. Freehand prints "id" or "id  (name)" on each line. */
async function offeredModels(
  { config, directory }: HarnessContext,
  signal: AbortSignal,
): Promise<Set<string>> {
  const { stdout } = await promisify(execFile)(
    freehandExecutable(config),
    ["models"],
    { cwd: directory, env: withoutBotToken(config.token), signal },
  );
  const printed = stdout.matchAll(/^(\S+)(?: {2}\(.*\))?$/gmu);
  return new Set(Array.from(printed, ([, id = ""]) => id));
}

async function listModels(
  context: HarnessContext,
  signal: AbortSignal,
  need: "choice" | "efforts" = "choice",
): Promise<HarnessModel[]> {
  const home = freehandHome(process.env, context.directory);
  const source = await freehandModelSource(home);
  // Without offered models the list still has the levels that /effort needs.
  if (source === "none") return readFreehandModels(home, new Set());
  if (source === "saved") {
    // Asking takes several seconds with a ChatGPT sign-in.
    const saved = await readFreehandModels(home);
    if (saved.some((model) => !model.hidden)) return saved;
  }
  try {
    return await readFreehandModels(home, await offeredModels(context, signal));
  } catch (error) {
    if (need === "choice") throw error;
    // A service without a list must not block /effort.
    const known = await readFreehandModels(home, new Set());
    if (!known.length) throw error;
    return known;
  }
}

function savedSession(
  store: Store,
  sessionId: string,
): FreehandSession | undefined {
  const session = saved(store, sessionCursor, sessionSchema);
  if (session?.sessionId === sessionId)
    return { id: session.id, path: session.path };
}

/** The conversation that the next task continues. */
export function currentFreehandSession(
  store: Store,
): FreehandSession | undefined {
  const descriptor = store.getCursor("adapter-descriptor");
  return descriptor ? savedSession(store, externalId(descriptor)) : undefined;
}

/** Makes a conversation that Freehand already has the current one. */
export function adoptFreehandSession(
  store: Store,
  session: FreehandSession,
  startedAt: string,
): void {
  const sessionId = randomUUID();
  const active = store.getCursor("active-session");
  const row = {
    id: randomUUID(),
    entityId: store.getCursor("entity-id") ?? "",
    harness: sessionKind,
    externalId: sessionId,
    startedAt,
    endedAt: null,
  };
  store.atomic(() => {
    store.setCursor(sessionCursor, JSON.stringify({ sessionId, ...session }));
    if (
      !store.activateSession(
        row,
        describeSession(sessionId),
        active === "" ? undefined : active,
      )
    )
      throw new Error("The bridge state changed before the conversation did");
  });
}

function adapter(
  context: HarnessContext,
  sessionId: string = randomUUID(),
): FreehandAdapter {
  const { config, directory, store } = context;
  return new FreehandAdapter({
    executable: freehandExecutable(config),
    cwd: directory,
    env: withoutBotToken(config.token),
    home: freehandHome(process.env, directory),
    scoped: true,
    sessionId,
    session: () => savedSession(store, sessionId),
    onSession: (session) => {
      store.setCursor(sessionCursor, JSON.stringify({ sessionId, ...session }));
    },
    beforeSpawn: async () => {
      await assertFreehandProcessExited(store);
      await restoreSavedCompaction(store);
    },
    onSpawn: (owner) => {
      store.setCursor(processCursor, JSON.stringify(owner));
    },
    onExit: () => {
      store.setCursor(processCursor, "");
    },
    onForcedCompaction: (forced) => {
      store.setCursor(compactionCursor, JSON.stringify(forced));
    },
    restoreCompaction: () => restoreSavedCompaction(store),
    listModels: (signal, need) => listModels(context, signal, need),
  });
}

function externalId(descriptor: string): string {
  return descriptorSchema.parse(JSON.parse(descriptor)).sessionId;
}
function describeSession(sessionId: string): string {
  return JSON.stringify({ kind: "print", sessionId });
}
function persist(
  _current: HarnessAdapter,
  store: Store,
  sessionId?: string,
): void {
  if (sessionId)
    store.setCursor("adapter-descriptor", describeSession(sessionId));
  else if (!store.getCursor("adapter-descriptor"))
    throw new Error("Freehand session ID is required before persistence");
}

const telegram: HarnessTelegram = {
  menu: [
    "stop",
    "status",
    "new",
    "compact",
    "format",
    "model",
    "effort",
    "help",
  ],
  statusLabel: () => "Freehand",
  welcome: (strings) => strings.freehandWelcome,
  queueOnly: (strings) => strings.freehandQueueOnly,
  unsupported: { fast: (strings) => strings.freehandUnsupported },
  failure: (strings, event, config) => {
    switch (event.errorCode) {
      case "authenticationRequired":
        return strings.freehandAuth.replace("freehand login", () =>
          freehandLoginCommand(config),
        );
      case "sessionNotFound":
        return strings.freehandSessionLost;
      case "sessionBusy":
        return strings.freehandBusy;
      case "versionMismatch":
        return strings.freehandVersionMismatch;
      case "processCleanupFailed":
        return withAgent(strings.cleanupFailed, "Freehand");
      default:
        return strings.freehandFailed;
    }
  },
};

export const freehandHarness: HarnessDefinition = {
  id: "freehand",
  displayName: "Freehand",
  telegram,
  restartPolicy: "resume-interrupted",
  preflight,
  loginCommand: freehandLoginCommand,
  sessionKind: () => sessionKind,
  ownsSession: (kind) => kind === sessionKind,
  open: async (context) => {
    await recoverFreehandOwner(context.store);
    const descriptor = context.store.getCursor("adapter-descriptor");
    return adapter(context, descriptor ? externalId(descriptor) : undefined);
  },
  fresh: (context) => Promise.resolve(adapter(context)),
  describe: (_adapter, sessionId) => describeSession(sessionId),
  persist,
  externalId,
  sessionLost: () => false,
  mayStartService: () => false,
  serviceDown: () => false,
  terminate: (current) => current.close(),
  probeSearch: () =>
    Promise.reject(
      new Error("Freehand does not support an agent search probe"),
    ),
};
