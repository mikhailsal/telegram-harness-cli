import { readFile } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { CommandsNotStoppedError } from "../../../src/adapters/contract.ts";
import { stopBackgroundTerminals } from "../../../src/adapters/codex-tmux/terminals.ts";
import { TmuxRunner } from "../../../src/adapters/tmux-runner.ts";

const identity = {
  paneId: "%1",
  pid: "1",
  executable: "/codex",
  startTime: "1",
};
const screen = (name: string): Promise<string> =>
  readFile(`tests/fixtures/codex-tmux/pane/${name}.txt`, "utf8");
afterEach(() => vi.restoreAllMocks());

/** A pane that moves to the next screen when Codex receives a keystroke. */
async function pane(initial: string, typed: string, entered: string) {
  const runner = new TmuxRunner("owned");
  vi.spyOn(runner, "guardWorkspace").mockResolvedValue();
  const capture = vi
    .spyOn(runner, "capture")
    .mockResolvedValue(await screen(initial));
  const type = vi.spyOn(runner, "type").mockImplementation(async () => {
    capture.mockResolvedValue(await screen(typed));
  });
  const key = vi.spyOn(runner, "key").mockImplementation(async () => {
    capture.mockResolvedValue(await screen(entered));
  });
  const stop = (timeoutMs = 1000) =>
    stopBackgroundTerminals({
      runner,
      identity,
      cwd: "/work",
      timeoutMs,
      pollMs: 1,
    });
  return { stop, type, key };
}

it("ends the commands an interrupted turn left running", async () => {
  const { stop, type, key } = await pane(
    "background-terminal",
    "background-stop-typed",
    "background-stopped",
  );
  await stop();
  expect(type.mock.calls).toEqual([[identity, "/stop"]]);
  expect(key.mock.calls).toEqual([[identity, "Enter"]]);
});
it("does not wait for Codex to report the commands", async () => {
  const { stop, type, key } = await pane(
    "empty",
    "background-stop-typed",
    "empty",
  );
  await stop();
  expect(type.mock.calls).toEqual([[identity, "/stop"]]);
  expect(key.mock.calls).toEqual([[identity, "Enter"]]);
});
it("reports commands that keep running after /stop", async () => {
  const { stop } = await pane(
    "background-terminal",
    "background-stop-typed",
    "background-terminal",
  );
  await expect(stop(10)).rejects.toEqual(
    new CommandsNotStoppedError(
      new Error("Codex background commands are still running"),
    ),
  );
});
it("does not press Enter on a composer that shows something else", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { stop, type, key } = await pane(
    "background-terminal",
    "typed",
    "background-stopped",
  );
  const stopped = expect(stop()).rejects.toBeInstanceOf(
    CommandsNotStoppedError,
  );
  await vi.waitFor(() => {
    expect(type).toHaveBeenCalled();
  });
  vi.setSystemTime(Date.now() + 6000);
  await stopped;
  expect(key).not.toHaveBeenCalled();
  vi.useRealTimers();
});
