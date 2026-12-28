import {
  SessionEndedError,
  type AdapterEvent,
  type HarnessAdapter,
} from "../adapters/contract.js";
import { CodexTmuxAdapter } from "../adapters/codex-tmux/index.js";
import { liveProcess } from "../adapters/pane-process.js";
import type { Store } from "../store/index.js";
import {
  protocolAdapter,
  tmuxAdapter,
  type CodexDescriptor,
} from "./codex-adapters.js";
import type { HarnessContext } from "./contract.js";

/** codex.adapter changed while a task of the previous mode was running. */
export class CodexModeBusyError extends Error {
  readonly mode: CodexDescriptor["kind"];
  constructor(mode: CodexDescriptor["kind"]) {
    super(`An unfinished Codex task needs codex.adapter "${mode}"`);
    this.name = "CodexModeBusyError";
    this.mode = mode;
  }
}

export async function freshCodex(
  context: HarnessContext,
): Promise<HarnessAdapter> {
  return context.config.codex.adapter === "protocol"
    ? protocolAdapter(context)
    : tmuxAdapter(context);
}

/** A saved session cannot continue in the other mode. The bridge ends it and
 * starts a new one; other programs, such as thc attach, only get an error. */
export async function changedMode(
  context: HarnessContext,
  saved: CodexDescriptor,
): Promise<HarnessAdapter> {
  return Object.assign(await freshCodex(context), {
    reopen: async (): Promise<boolean> => {
      const unseen = await endPrevious(context, saved);
      throw new SessionEndedError("codex.adapter has changed", unseen);
    },
    reconcile: () =>
      Promise.reject(
        new Error(
          "codex.adapter differs from the saved session; restart the bridge to start a new one",
        ),
      ),
  });
}

/** Returns what the previous session did that the bridge has not seen. */
async function endPrevious(
  context: HarnessContext,
  saved: CodexDescriptor,
): Promise<AdapterEvent[]> {
  const { store } = context;
  if (
    saved.kind === "tmux" &&
    !(await liveProcess(saved.descriptor.identity))
  ) {
    // The task is over with its pane, whatever the store says. A rollout that
    // cannot be read must not hold up the new session.
    return withPrevious(context, saved, (previous) =>
      unseenEvents(store, previous),
    ).catch(() => []);
  }
  // The Codex daemon would keep running the task without the bridge.
  if (isBusy(store)) throw new CodexModeBusyError(saved.kind);
  return withPrevious(context, saved, async (previous) => {
    const unseen = await unseenEvents(store, previous);
    if (runsUnseenTask(store, unseen)) throw new CodexModeBusyError(saved.kind);
    if (previous instanceof CodexTmuxAdapter) await previous.terminateSession();
    return unseen;
  }).catch((error: unknown) => {
    // The owner may leave the daemon because it does not answer.
    if (saved.kind === "tmux" || error instanceof CodexModeBusyError)
      throw error;
    return [];
  });
}

function unseenEvents(
  store: Store,
  previous: HarnessAdapter,
): Promise<AdapterEvent[]> {
  const cursor = store.getCursor("adapter-cursor");
  return previous.reconcile(cursor === "" ? undefined : cursor);
}

async function withPrevious<T>(
  context: HarnessContext,
  saved: CodexDescriptor,
  action: (previous: HarnessAdapter) => Promise<T>,
): Promise<T> {
  const previous =
    saved.kind === "tmux"
      ? await tmuxAdapter(context, saved)
      : protocolAdapter(context, saved.sessionId);
  try {
    return await action(previous);
  } finally {
    await previous.close();
  }
}

/** The owner started a task in Codex itself while the bridge was off. */
function runsUnseenTask(store: Store, events: AdapterEvent[]): boolean {
  let running: string | undefined;
  for (const { kind, turnId } of events) {
    if (kind === "turn-started") running = turnId;
    if (kind === "turn-completed" && (!turnId || turnId === running))
      running = undefined;
  }
  // A task that ended with an earlier pane has no end in the rollout.
  return (
    running !== undefined &&
    !store
      .listTurns(["completed", "failed", "cancelled", "interrupted"])
      .some((turn) => turn.externalTurnId === running)
  );
}

function isBusy(store: Store): boolean {
  return (
    store.listTurns(["submitting", "active", "uncertain"]).length > 0 ||
    store.listRequests(["pending", "answering"]).length > 0
  );
}
