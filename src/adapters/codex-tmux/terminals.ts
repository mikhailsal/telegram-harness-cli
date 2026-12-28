import { setTimeout as sleep } from "node:timers/promises";
import type { PaneIdentity, TmuxRunner } from "../tmux-runner.ts";
import { hasBackgroundTerminals, isTypedCommand, parsePane } from "./pane.ts";
import { waitForEmptyComposer } from "./ui.ts";

const command = "/stop";
export interface PaneAccess {
  runner: TmuxRunner;
  identity: PaneIdentity;
  cwd: string;
  timeoutMs: number;
  pollMs: number;
}

/** Codex keeps the shell commands of an interrupted turn running. Its own
 * /stop command ends them. */
export async function stopBackgroundTerminals(
  access: PaneAccess,
): Promise<void> {
  const { runner, identity, cwd, timeoutMs, pollMs } = access;
  await waitForEmptyComposer(runner, identity, cwd, timeoutMs, pollMs);
  // The status line may appear shortly after the composer.
  if (!(await shows(access, hasBackgroundTerminals, 1000))) return;
  await runner.type(identity, command);
  if (!(await shows(access, (pane) => isTypedCommand(pane, command), 5000)))
    throw new Error("Codex composer does not show the typed command");
  await runner.key(identity, "Enter");
  const stopped = (pane: string) =>
    parsePane(pane).kind === "empty" && !hasBackgroundTerminals(pane);
  if (!(await shows(access, stopped, timeoutMs)))
    throw new Error("Codex background commands are still running");
}

async function shows(
  { runner, identity, pollMs }: PaneAccess,
  expected: (pane: string) => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (expected(await runner.capture(identity))) return true;
    if (Date.now() >= deadline) return false;
    await sleep(pollMs);
  }
}
