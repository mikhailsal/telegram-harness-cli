import { CommandsNotStoppedError } from "../adapters/contract.js";
import type { RuntimeContext } from "./context.js";

// By the agent's ID: messages added to a running turn share it.
const commandKey = (externalId: string): string =>
  `command-not-stopped/${externalId}`;

/** Returns once the turn has stopped, even if a command it started may still
 * run: a second interrupt would find no turn to stop. */
export async function interruptTurn(
  ctx: RuntimeContext,
  turnId: string,
  externalId: string,
): Promise<void> {
  try {
    await ctx.adapter.interrupt(externalId);
  } catch (error) {
    if (!(error instanceof CommandsNotStoppedError)) throw error;
    ctx.store.setCursor(commandKey(externalId), "1");
    ctx.log("stop.command-not-stopped", { turn: turnId });
  }
}

export const commandMayRun = (
  ctx: RuntimeContext,
  externalId: string | null,
): boolean =>
  externalId !== null && ctx.store.getCursor(commandKey(externalId)) === "1";
