import {
  SessionEndedError,
  type AdapterEvent,
  type HarnessAdapter,
} from "../adapters/contract.js";
import { liveProcess } from "../adapters/pane-process.js";
import type { Store } from "../store/index.js";
import {
  protocolAdapter,
  tmuxAdapter,
  type CodexDescriptor,
} from "./codex-adapters.js";
import type { HarnessContext } from "./contract.js";

type SavedPane = Extract<CodexDescriptor, { kind: "tmux" }>;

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
  if (saved.kind === "tmux") return endPane(context, saved);
  // A task ends with its pane, but the Codex daemon would keep running it.
  if (isBusy(context.store)) throw new CodexModeBusyError(saved.kind);
  return [];
}

async function endPane(
  context: HarnessContext,
  saved: SavedPane,
): Promise<AdapterEvent[]> {
  const unseenEvents = (previous: Previous): Promise<AdapterEvent[]> => {
    const cursor = context.store.getCursor("adapter-cursor");
    return previous.reconcile(cursor === "" ? undefined : cursor);
  };
  // The session is over: a rollout that cannot be read must not hold up the
  // new one, and its turns are then reported as interrupted.
  if (!(await liveProcess(saved.descriptor.identity)))
    return withPrevious(context, saved, unseenEvents).catch(() => []);
  if (isBusy(context.store)) throw new CodexModeBusyError(saved.kind);
  return withPrevious(context, saved, async (previous) => {
    const unseen = await unseenEvents(previous);
    if (runsUnseenTask(context.store, unseen))
      throw new CodexModeBusyError(saved.kind);
    await previous.terminateSession();
    return unseen;
  });
}

type Previous = Awaited<ReturnType<typeof tmuxAdapter>>;
async function withPrevious<T>(
  context: HarnessContext,
  saved: SavedPane,
  action: (previous: Previous) => Promise<T>,
): Promise<T> {
  const previous = await tmuxAdapter(context, saved);
  try {
    return await action(previous);
  } finally {
    await previous.close();
  }
}

/** The owner started a task in the terminal while the bridge was off. */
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
