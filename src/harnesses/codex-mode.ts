import {
  SessionEndedError,
  type AdapterEvent,
  type HarnessAdapter,
} from "../adapters/contract.js";
import { ProtocolAdapter } from "../adapters/codex-protocol/index.js";
import { CodexTmuxAdapter } from "../adapters/codex-tmux/index.js";
import { liveProcess } from "../adapters/pane-process.js";
import type { Store, Turn } from "../store/index.js";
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
  return withPrevious(context, saved, async (previous) => {
    const unseen = await unseenEvents(store, previous).catch(
      (error: unknown) => {
        // The owner may leave a daemon that does not answer.
        if (saved.kind === "tmux" && !isBusy(store, [])) throw error;
        return [];
      },
    );
    // The Codex daemon would keep running the task without the bridge.
    if (isBusy(store, unseen) || runsUnseenTask(store, unseen))
      throw new CodexModeBusyError(saved.kind);
    if (previous instanceof CodexTmuxAdapter) await previous.terminateSession();
    return unseen;
  });
}

function unseenEvents(
  store: Store,
  previous: HarnessAdapter,
): Promise<AdapterEvent[]> {
  const cursor = store.getCursor("adapter-cursor");
  // The daemon returns its whole history anyway, and the engine skips what it
  // has seen. A cursor the bridge made up itself is not in that history.
  const whole = cursor === "" || previous instanceof ProtocolAdapter;
  return previous.reconcile(whole ? undefined : cursor);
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

/** The bridge knows of a task, and the replayed events do not end it. */
function isBusy(store: Store, events: AdapterEvent[]): boolean {
  const ended = endedTurns(events);
  const open = (turn: Turn | undefined): boolean =>
    !turn || !(ended.has(turn.id) || ended.has(turn.externalTurnId));
  // A task that asked for a secret has failed here, but may still run in Codex.
  const session = store.getCursor("active-session");
  const unstopped = store
    .listTurns(["failed"])
    .filter(
      (turn) =>
        turn.sessionId === session &&
        store.getCursor(`secret-interrupt/${turn.id}`),
    );
  return (
    [
      ...store.listTurns(["submitting", "active", "uncertain"]),
      ...unstopped,
    ].some(open) ||
    store
      .listRequests(["pending", "answering"])
      .some((request) => open(store.getTurn(request.turnId)))
  );
}

/** Codex IDs of the turns that ended, and the bridge's own IDs for them. */
function endedTurns(events: AdapterEvent[]): Set<string | null> {
  const ended = new Set<string | null>();
  for (const { kind, turnId } of events)
    if (kind === "turn-completed" && turnId) ended.add(turnId);
  let current: string | undefined;
  for (const { turnId, correlationId } of events) {
    // In a rollout the input does not name its turn; it follows the start.
    current = turnId ?? current;
    if (current && correlationId && ended.has(current))
      ended.add(correlationId);
  }
  return ended;
}
