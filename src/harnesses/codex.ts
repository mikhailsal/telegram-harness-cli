import { ProtocolAdapter } from "../adapters/codex-protocol/index.js";
import { RpcError } from "../adapters/codex-protocol/transport.js";
import { CodexTmuxAdapter } from "../adapters/codex-tmux/index.js";
import {
  SessionEndedError,
  type HarnessAdapter,
} from "../adapters/contract.js";
import { sandboxPolicy } from "../core/codex.js";
import { withoutBotToken, type Config } from "../core/config.js";
import type { Store } from "../store/index.js";
import {
  parseDescriptor,
  protocolAdapter,
  tmuxAdapter,
} from "./codex-adapters.js";
import { changedMode, CodexModeBusyError, freshCodex } from "./codex-mode.js";
import type { HarnessContext, HarnessDefinition } from "./contract.js";
import { codexTelegram } from "./telegram.js";

const sessionKinds = new Set(["codex-protocol", "codex-tmux"]);

function daemonUnavailable(error: unknown): boolean {
  return (
    error instanceof Error &&
    /socket|connect|offline|daemon|websocket|ECONNREFUSED|ENOENT/i.test(
      error.message,
    )
  );
}
function snapshot(adapter: HarnessAdapter, sessionId: string): string {
  return JSON.stringify(
    adapter instanceof CodexTmuxAdapter
      ? { kind: "tmux", descriptor: adapter.snapshot() }
      : { kind: "protocol", sessionId },
  );
}
async function open(context: HarnessContext): Promise<HarnessAdapter> {
  const stored = context.store.getCursor("adapter-descriptor");
  const saved = stored ? parseDescriptor(stored) : undefined;
  const mode = context.config.codex.adapter;
  if (saved && saved.kind !== mode) return changedMode(context, saved);
  if (mode === "tmux") return tmuxAdapter(context, saved);
  return protocolAdapter(
    context,
    saved?.kind === "protocol" ? saved.sessionId : undefined,
  );
}
function persist(adapter: HarnessAdapter, store: Store, sessionId?: string) {
  if (adapter instanceof CodexTmuxAdapter) {
    store.setCursor("adapter-descriptor", snapshot(adapter, ""));
    return;
  }
  if (sessionId)
    store.setCursor("adapter-descriptor", snapshot(adapter, sessionId));
  else if (!store.getCursor("adapter-descriptor"))
    throw new Error("Protocol session id is required before persistence");
}
async function probeSearch(context: HarnessContext) {
  const adapter = await open(context);
  try {
    await adapter.reconcile(context.store.getCursor("adapter-cursor"));
    if (!(adapter instanceof ProtocolAdapter))
      throw new Error(
        "This adapter cannot execute a search probe inside the agent context",
      );
    const { token } = context.config;
    const env = withoutBotToken(token);
    return await adapter.commandExec(
      [
        "bash",
        "-lc",
        "command -v thc >/dev/null && thc search __thc_doctor_probe__ --limit 1",
      ],
      {
        cwd: context.directory,
        // command/exec merges overrides with the daemon's environment.
        env: "env" in token ? { ...env, [token.env]: null } : env,
        sandboxPolicy: sandboxPolicy(context.config.sandbox, context.directory),
      },
    );
  } finally {
    await adapter.close();
  }
}

export const codexHarness: HarnessDefinition = {
  id: "codex",
  displayName: "Codex",
  telegram: codexTelegram,
  sessionKind: (config: Config) => `codex-${config.codex.adapter}`,
  ownsSession: (kind) => sessionKinds.has(kind),
  open,
  fresh: freshCodex,
  describe: snapshot,
  persist,
  externalId: (descriptor) => {
    const saved = parseDescriptor(descriptor);
    return saved.kind === "protocol"
      ? saved.sessionId
      : saved.descriptor.localId;
  },
  // A protocol thread whose rollout Codex deleted cannot be resumed.
  sessionLost: (error, externalId, config) =>
    error instanceof SessionEndedError ||
    (error instanceof RpcError &&
      error.code === -32600 &&
      config.codex.adapter === "protocol" &&
      error.message === `no rollout found for thread id ${externalId}`),
  blocked: (error, strings) =>
    error instanceof CodexModeBusyError
      ? strings.codexModeBusy.replace("{mode}", error.mode)
      : undefined,
  mayStartService: (error, config) =>
    config.codex.adapter === "protocol" &&
    config.codex.daemon_autostart &&
    daemonUnavailable(error),
  serviceDown: (error, config) =>
    config.codex.adapter === "protocol" &&
    !config.codex.daemon_autostart &&
    daemonUnavailable(error),
  terminate: async (adapter) => {
    if (adapter instanceof CodexTmuxAdapter) await adapter.terminateSession();
  },
  probeSearch,
};
