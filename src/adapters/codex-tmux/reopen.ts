import { randomUUID } from "node:crypto";
import { SessionEndedError } from "../contract.ts";
import { TmuxRunner } from "../tmux-runner.ts";
import { findRollout, isMissing } from "./files.ts";
import type { TmuxDescriptor, TmuxOptions } from "./index.ts";
import { codexLaunch, startPane } from "./launch.ts";
import { validateRollout } from "./restore.ts";

/** Starts Codex again after its pane process has ended, for example with the
 * bridge service. Codex appends to the same rollout, so the saved position in
 * it stays valid. */
export async function reopenPane(
  options: TmuxOptions,
  saved: TmuxDescriptor,
): Promise<TmuxDescriptor> {
  const session = await continuedSession(options, saved);
  const server = `thc-${randomUUID()}`;
  const identity = await startPane(
    new TmuxRunner(server, options.env),
    codexLaunch(options, session.cwd, session.originator, session.threadId),
  );
  return { ...session, server, identity };
}

async function continuedSession(
  options: TmuxOptions,
  saved: TmuxDescriptor,
): Promise<TmuxDescriptor> {
  if (saved.threadId) {
    await requireRollout(options, saved);
    return saved;
  }
  const found = await findRollout(options.codexHome, saved);
  if (found) return { ...saved, ...found };
  // Codex saves nothing before the first message, so there is no conversation
  // to resume. A new originator keeps the two processes apart.
  return {
    ...saved,
    originator: `thc-${randomUUID()}`,
    startedAt: Date.now(),
    cursor: 0,
  };
}

async function requireRollout(
  options: TmuxOptions,
  saved: TmuxDescriptor,
): Promise<void> {
  try {
    await validateRollout(options, saved);
  } catch (error) {
    if (!isMissing(error)) throw error;
    throw new SessionEndedError("Codex no longer has the saved conversation");
  }
}
