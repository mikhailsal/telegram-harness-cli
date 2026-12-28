import { randomUUID } from "node:crypto";
import { liveProcess, processEnds } from "../pane-process.ts";
import { TmuxRunner } from "../tmux-runner.ts";
import { guardLaunch, type AgyTmuxDescriptor } from "./identity.ts";
import { conversations } from "./transcript.ts";

interface NativeOptions {
  cwd: string;
  executable: string;
  root: string;
  env: NodeJS.ProcessEnv;
  ackMs: number;
  pollMs?: number;
}

export async function launchPane(
  { cwd, executable, env, root }: NativeOptions,
  sessionId: string,
  previous?: AgyTmuxDescriptor,
): Promise<AgyTmuxDescriptor> {
  const server = `thc-agy-${randomUUID()}` as const;
  const runner = new TmuxRunner(server, env);
  const conversation = previous?.conversation;
  const existing = conversation ? undefined : await conversations(root);
  try {
    const pane = await runner.start({
      cwd,
      session: "agy",
      argv: [
        executable,
        "--mode",
        "auto",
        ...(conversation ? ["--conversation", conversation] : []),
      ],
      sessionEnv: { THC_AGY_TMUX_OWNER: server },
      ignoreUserConfig: true,
    });
    return {
      kind: "agy-tmux",
      sessionId,
      server,
      cwd,
      pane,
      ...(conversation
        ? { conversation, checkpoint: previous.checkpoint }
        : { existing }),
    };
  } catch (error) {
    // The socket name was generated here and has never been used before.
    await runner.run("kill-server").catch(() => undefined);
    throw error;
  }
}

export async function ownedRunner(
  options: NativeOptions,
  saved: AgyTmuxDescriptor,
): Promise<TmuxRunner> {
  const runner = new TmuxRunner(saved.server, options.env);
  await guardLaunch(saved, options.executable);
  await runner.guardWorkspace(saved.pane, options.cwd);
  return runner;
}

export async function hasWritableClient(runner: TmuxRunner): Promise<boolean> {
  const clients = await runner.run("list-clients", "-F", "#{client_flags}");
  return clients
    .trim()
    .split("\n")
    .some((flags) => flags && !flags.split(",").includes("read-only"));
}

export async function replacePane(
  options: NativeOptions,
  saved: AgyTmuxDescriptor,
  live: boolean,
): Promise<AgyTmuxDescriptor> {
  if (live) {
    const runner = await ownedRunner(options, saved);
    if (await hasWritableClient(runner))
      throw new Error(
        "Detach the writable client before replacing the Antigravity pane",
      );
    await runner.run("kill-server");
    await waitForExit(options, saved);
  }
  // Preserve the bridge session ID but never bind a rewritten transcript again.
  return launchPane(
    options,
    saved.sessionId,
    saved.replacement === "fresh" ? undefined : saved,
  );
}

async function waitForExit(
  options: NativeOptions,
  saved: AgyTmuxDescriptor,
): Promise<void> {
  if (!(await processEnds(saved.pane, options.ackMs, options.pollMs ?? 500)))
    throw new Error("Previous Antigravity pane process is still running");
}

export async function endPane(
  options: NativeOptions,
  saved: AgyTmuxDescriptor,
): Promise<void> {
  if (!(await liveProcess(saved.pane))) return;
  try {
    const runner = await ownedRunner(options, saved);
    await runner.run("kill-server");
  } catch (error) {
    // Stopping the bridge service ends the same tmux server at this moment.
    if (!(await processEnds(saved.pane, options.ackMs, options.pollMs)))
      throw error;
  }
}
