import { execFile as execFileCallback, spawn } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { processDirectory, processExecutable } from "./pane-process.ts";

const execFile = promisify(execFileCallback);

export interface PaneIdentity {
  paneId: string;
  pid: string;
  executable: string;
  startTime: string;
}
export interface TmuxLaunch {
  session: string;
  cwd: string;
  argv: readonly [executable: string, ...args: string[]];
  sessionEnv?: Readonly<Record<string, string>>;
  ignoreUserConfig?: boolean;
}
export class TmuxRunner {
  readonly server: string;
  private readonly env: NodeJS.ProcessEnv;
  constructor(server: string, env: NodeJS.ProcessEnv = process.env) {
    this.server = server;
    this.env = env;
  }
  async run(...args: string[]): Promise<string> {
    const { stdout } = await execFile("tmux", ["-L", this.server, ...args], {
      env: this.env,
      maxBuffer: 1024 * 1024,
    });
    return stdout;
  }
  async start(launch: TmuxLaunch): Promise<PaneIdentity> {
    const { session, cwd, argv, sessionEnv } = launch;
    await this.run(
      ...(launch.ignoreUserConfig ? ["-f", "/dev/null"] : []),
      "new-session",
      "-d",
      "-s",
      session,
      "-x",
      "160",
      "-y",
      "40",
      "-c",
      cwd,
      ...Object.entries(sessionEnv ?? {}).flatMap(([key, value]) => [
        "-e",
        `${key}=${value}`,
      ]),
      ...argv,
    );
    return this.identify(session, argv[0]);
  }
  private async identify(
    session: string,
    executable: string,
  ): Promise<PaneIdentity> {
    const [paneId, pid] = (
      await this.run(
        "display-message",
        "-p",
        "-t",
        session,
        "#{pane_id} #{pane_pid}",
      )
    )
      .trim()
      .split(" ");
    if (!paneId || !pid) throw new Error("Unable to identify tmux pane");
    const expected = await realpath(executable);
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        const actual = await processExecutable(pid);
        if (actual === expected)
          return {
            paneId,
            pid,
            executable: actual,
            startTime: await processStart(pid),
          };
      } catch {
        /* Process may still be starting. */
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("Pane is not running the requested native executable");
  }
  async guard(identity: PaneIdentity): Promise<void> {
    const value = (
      await this.run(
        "display-message",
        "-p",
        "-t",
        identity.paneId,
        "#{pane_id} #{pane_pid}",
      )
    ).trim();
    if (
      value !== `${identity.paneId} ${identity.pid}` ||
      (await processExecutable(identity.pid)) !== identity.executable ||
      (await processStart(identity.pid)) !== identity.startTime
    )
      throw new Error("tmux pane identity changed");
  }
  async capture(identity: PaneIdentity): Promise<string> {
    await this.guard(identity);
    return this.run("capture-pane", "-p", "-t", identity.paneId);
  }
  async guardWorkspace(identity: PaneIdentity, cwd: string): Promise<void> {
    await this.guard(identity);
    if ((await this.directory(identity)) !== cwd)
      throw new Error("tmux pane workspace changed");
  }
  /** When the process hides its directory, the one tmux started it in. */
  async directory(identity: PaneIdentity): Promise<string> {
    const actual = await processDirectory(identity.pid);
    if (actual !== undefined) return actual;
    const started = await this.run(
      "display-message",
      "-p",
      "-t",
      identity.paneId,
      "#{session_path}",
    );
    return realpath(started.replace(/\n$/u, ""));
  }
  /** When the process hides its environment, the values tmux started it with. */
  async sessionVariable(identity: PaneIdentity, name: string): Promise<string> {
    const line = await this.run(
      "show-environment",
      "-t",
      identity.paneId,
      name,
    );
    return line.replace(/\n$/u, "");
  }
  async paste(
    identity: PaneIdentity,
    text: string,
    requireOpen?: () => void,
  ): Promise<void> {
    await this.guard(identity);
    requireOpen?.();
    await this.load(text);
    await this.guard(identity);
    requireOpen?.();
    await this.run("paste-buffer", "-d", "-p", "-t", identity.paneId);
  }
  async key(
    identity: PaneIdentity,
    key: string,
    requireOpen?: () => void,
  ): Promise<void> {
    await this.guard(identity);
    requireOpen?.();
    await this.run("send-keys", "-t", identity.paneId, key);
  }
  /** Types text as keystrokes: Codex runs no slash command from a paste. */
  async type(identity: PaneIdentity, text: string): Promise<void> {
    await this.guard(identity);
    await this.run("send-keys", "-l", "-t", identity.paneId, text);
  }
  async load(text: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const child = spawn("tmux", ["-L", this.server, "load-buffer", "-"], {
        env: this.env,
      });
      child.once("error", reject);
      child.once("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`tmux load-buffer exited ${String(code)}`));
      });
      child.stdin.end(text);
    });
  }
}
async function processStart(pid: string): Promise<string> {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8");
  const values = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const started = values[19];
  if (!started) throw new Error("Cannot read process identity");
  return started;
}
