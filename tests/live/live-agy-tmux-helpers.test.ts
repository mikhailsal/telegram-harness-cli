import { afterEach, expect, it, vi } from "vitest";
import * as identity from "../../src/adapters/agy-tmux/identity.ts";
import { TmuxRunner } from "../../src/adapters/tmux-runner.ts";
import { terminatePane, withAgyCleanup } from "./live-agy-tmux-helpers.ts";

const saved: identity.AgyTmuxDescriptor = {
  kind: "agy-tmux",
  sessionId: "967fdddb-0763-4ea3-9bfb-cbad454e408c",
  server: "thc-agy-967fdddb-0763-4ea3-9bfb-cbad454e408c",
  cwd: "/scratch/workspace",
  pane: { paneId: "%0", pid: "145", executable: "/native/agy", startTime: "9" },
};

function pane() {
  return {
    live: vi
      .spyOn(identity, "liveProcess")
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false),
    launch: vi.spyOn(identity, "guardLaunch").mockResolvedValue(),
    workspace: vi
      .spyOn(TmuxRunner.prototype, "guardWorkspace")
      .mockResolvedValue(),
    run: vi.spyOn(TmuxRunner.prototype, "run").mockResolvedValue(""),
  };
}
function tmuxError(stderr: string) {
  return Object.assign(new Error("tmux command failed"), {
    code: 1,
    cmd: `tmux -L ${saved.server} display-message`,
    stderr,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("kills only the selected live pane after checking its ownership and workspace", async () => {
  const { launch, live, workspace, run } = pane();
  await terminatePane(saved);
  expect(launch).toHaveBeenCalledWith(saved, saved.pane.executable);
  expect(workspace).toHaveBeenCalledWith(saved.pane, saved.cwd);
  expect(run).toHaveBeenCalledExactlyOnceWith("kill-server");
  expect(run.mock.contexts[0]).toMatchObject({ server: saved.server });
  expect(live.mock.calls).toEqual([[saved.pane], [saved.pane]]);
});

it.each([
  [`no server running on /tmp/tmux-1000/${saved.server}`],
  [
    `error connecting to /tmp/tmux-1000/${saved.server} (No such file or directory)`,
  ],
  ["server exited unexpectedly\n"],
  [""],
])(
  "observes exit after the server vanishes during the guard: %j",
  async (stderr) => {
    const { live, workspace, run } = pane();
    workspace.mockRejectedValue(tmuxError(stderr));
    await terminatePane(saved);
    expect(live.mock.calls).toEqual([[saved.pane], [saved.pane]]);
    expect(run).not.toHaveBeenCalled();
  },
);

it("does not look up or kill another pane if the selected process already exited", async () => {
  const { live, launch, workspace, run } = pane();
  live.mockReset().mockResolvedValue(false);
  await terminatePane(saved);
  expect(live).toHaveBeenCalledExactlyOnceWith(saved.pane);
  expect(launch).not.toHaveBeenCalled();
  expect(workspace).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it("does not treat a live pane losing its tmux connection as a confirmed exit", async () => {
  vi.useFakeTimers();
  const { live, workspace, run } = pane();
  live.mockResolvedValue(true);
  const failure = tmuxError("no server running on the owned socket");
  workspace.mockRejectedValue(failure);
  const verified = expect(terminatePane(saved)).rejects.toBe(failure);
  await vi.advanceTimersByTimeAsync(10_100);
  await verified;
  expect(run).not.toHaveBeenCalled();
});

it("does not treat a mismatched workspace as disappearance even if the pane then exits", async () => {
  const { live, workspace, run } = pane();
  const failure = new Error("tmux pane workspace changed");
  workspace.mockRejectedValue(failure);
  await expect(terminatePane(saved)).rejects.toBe(failure);
  expect(live).toHaveBeenCalledTimes(1);
  expect(run).not.toHaveBeenCalled();
});

it("preserves the scenario failure and runs all cleanup steps when cleanup also fails", async () => {
  const scenario = new Error("failed to observe interruption");
  const cleanup = new Error("failed to close the pane");
  const closeBot = vi.fn();
  await expect(
    withAgyCleanup(
      () => {
        throw scenario;
      },
      () => Promise.reject(cleanup),
      closeBot,
    ),
  ).rejects.toMatchObject({ cause: scenario, errors: [scenario, cleanup] });
  expect(closeBot).toHaveBeenCalledOnce();
});
