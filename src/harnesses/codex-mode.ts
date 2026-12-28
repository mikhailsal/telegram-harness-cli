import {
  SessionEndedError,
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
      await endPrevious(context, saved);
      throw new SessionEndedError("codex.adapter has changed");
    },
    reconcile: () =>
      Promise.reject(
        new Error(
          "codex.adapter differs from the saved session; restart the bridge to start a new one",
        ),
      ),
  });
}

async function endPrevious(
  context: HarnessContext,
  saved: CodexDescriptor,
): Promise<void> {
  const pane =
    saved.kind === "tmux" && (await liveProcess(saved.descriptor.identity));
  // A task ends with its pane, but the Codex daemon would keep running it.
  if ((saved.kind === "protocol" || pane) && isBusy(context.store))
    throw new CodexModeBusyError(saved.kind);
  if (!pane) return;
  const previous = await tmuxAdapter(context, saved);
  try {
    await previous.terminateSession();
  } finally {
    await previous.close();
  }
}

function isBusy(store: Store): boolean {
  return (
    store.listTurns(["submitting", "active", "uncertain"]).length > 0 ||
    store.listRequests(["pending", "answering"]).length > 0
  );
}
