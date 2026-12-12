import {
  guardLaunch,
  liveProcess,
  type AgyTmuxDescriptor,
} from "../../src/adapters/agy-tmux/identity.ts";
import { TmuxRunner } from "../../src/adapters/tmux-runner.ts";
import { waitFor } from "./live-runtime.ts";

function lostDuringClose(error: Error, saved: AgyTmuxDescriptor): boolean {
  const failure = error as Error & {
    code?: number | string;
    path?: string;
    cmd?: string;
    stderr?: string;
  };
  if (failure.code === "ENOENT") {
    const proc = `/proc/${saved.pane.pid}/`;
    return ["cwd", "environ", "exe", "stat"].some(
      (file) => failure.path === proc + file,
    );
  }
  const { code, cmd, stderr } = failure;
  return (
    code === 1 &&
    cmd?.startsWith(`tmux -L ${saved.server} `) === true &&
    typeof stderr === "string" &&
    (stderr.trim() === "" ||
      stderr.trim() === "server exited unexpectedly" ||
      /^(?:no server running on |error connecting to .+ \((?:No such file or directory|Connection refused|Connection reset by peer)\))/u.test(
        stderr,
      ))
  );
}

export async function terminatePane(saved?: AgyTmuxDescriptor): Promise<void> {
  if (!saved || !(await liveProcess(saved.pane))) return;
  const runner = new TmuxRunner(saved.server);
  let closingError: Error | undefined;
  try {
    await guardLaunch(saved, saved.pane.executable);
    await runner.guardWorkspace(saved.pane, saved.cwd);
    await runner.run("kill-server");
  } catch (error) {
    if (!(error instanceof Error) || !lostDuringClose(error, saved))
      throw error;
    closingError = error;
  }
  // A tmux client can lose the server before the old pane's process exits.
  // Accept that ordering only after independently confirming the old PID exited.
  try {
    await waitFor(
      async () => !(await liveProcess(saved.pane)),
      "owned Antigravity pane exit",
      {},
      10_000,
    );
  } catch (error) {
    throw closingError ?? error;
  }
}

type Step = () => void | Promise<void>;

export async function withAgyCleanup(
  run: Step,
  ...cleanup: Step[]
): Promise<void> {
  const failures: unknown[] = [];
  for (const step of [run, ...cleanup]) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(
      failures,
      "Antigravity live scenario and cleanup failures",
      {
        cause: failures[0],
      },
    );
}
