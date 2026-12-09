import { setTimeout as sleep } from "node:timers/promises";
import { isExpectedPaste, parsePane } from "./pane.ts";
import type { PaneIdentity, TmuxRunner } from "../tmux-runner.ts";

export async function waitForEmptyComposer(
  runner: TmuxRunner,
  identity: PaneIdentity,
  cwd: string,
  timeoutMs: number,
  pollMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  do {
    await runner.guardWorkspace(identity, cwd);
    if (parsePane(await runner.capture(identity)).kind === "empty") return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(pollMs, remaining)),
    );
  } while (Date.now() <= deadline);
  throw new Error("Codex composer is not safely empty");
}

export async function waitForExpectedPaste(
  runner: TmuxRunner,
  identity: PaneIdentity,
  cwd: string,
  payload: string,
): Promise<void> {
  const deadline = Date.now() + 5000;
  await sleep(250);
  for (;;) {
    await runner.guardWorkspace(identity, cwd);
    const pane = await runner.capture(identity);
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    if (isExpectedPaste(parsePane(pane), payload)) return;
    // Codex briefly shows this hint after accepting a paste. Verify the entire
    // composer again once it clears before letting the caller press Enter.
    const lines = pane.trimEnd().split("\n");
    if (
      lines.pop() !== "  tab to queue message" ||
      !isExpectedPaste(parsePane(lines.join("\n")), payload)
    )
      break;
    await sleep(Math.min(250, remaining));
  }
  throw new Error("Composer does not match submitted input");
}
