// These tests replace OS and tmux boundaries; live probes are separate evidence.
import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  calls: [] as string[][],
  environments: [] as (NodeJS.ProcessEnv | undefined)[],
  result: "%1 42\n",
  executable: "/bin/codex",
  cwd: "/work",
  hidden: "",
  cmdline: "/bin/codex\0--no-daemon\0",
  stat: `42 (codex) ${Array(19).fill("0").join(" ")} 100`,
  exit: 0,
  input: "",
  failure: false,
}));
vi.mock("node:util", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:util")>();
  return {
    ...original,
    promisify:
      () =>
      (
        _command: string,
        args: string[],
        options: { env?: NodeJS.ProcessEnv },
      ) => {
        state.calls.push(args);
        state.environments.push(options.env);
        return state.failure
          ? Promise.reject(new Error("tmux failed"))
          : Promise.resolve({ stdout: state.result });
      },
  };
});
vi.mock("node:child_process", () => ({
  execFile: (
    _command: string,
    args: string[],
    _options: unknown,
    cb: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    state.calls.push(args);
    cb(state.failure ? new Error("tmux failed") : null, state.result, "");
  },
  spawn: (
    _command: string,
    args: string[],
    options: { env?: NodeJS.ProcessEnv },
  ) => {
    state.calls.push(args);
    state.environments.push(options.env);
    const child = new EventEmitter() as EventEmitter & {
      stdin: { end: (text: string) => void };
    };
    child.stdin = {
      end: (text) => {
        state.input = text;
        queueMicrotask(() => child.emit("close", state.exit));
      },
    };
    return child;
  },
}));
vi.mock("node:fs/promises", () => ({
  realpath: (path: string) => {
    if (!path.startsWith("/proc/")) return Promise.resolve(path);
    if (state.hidden)
      return Promise.reject(
        Object.assign(new Error("hidden"), { code: state.hidden }),
      );
    return Promise.resolve(
      path.endsWith("/cwd") ? state.cwd : state.executable,
    );
  },
  readFile: (path: string) =>
    Promise.resolve(path.endsWith("/cmdline") ? state.cmdline : state.stat),
}));
import { codexLaunch } from "../../../src/adapters/codex-tmux/launch.ts";
import { TmuxRunner } from "../../../src/adapters/tmux-runner.ts";
const identity = {
  paneId: "%1",
  pid: "42",
  executable: "/bin/codex",
  startTime: "100",
};
beforeEach(() => {
  state.calls = [];
  state.environments = [];
  state.result = "%1 42\n";
  state.executable = "/bin/codex";
  state.cwd = "/work";
  state.hidden = "";
  state.cmdline = "/bin/codex\0--no-daemon\0";
  state.stat = `42 (codex) ${Array(19).fill("0").join(" ")} 100`;
  state.exit = 0;
  state.input = "";
  state.failure = false;
});
// Regression: startup update prompts block input to owned tmux sessions.
// Found by /qa on 2026-11-07.
// Report: .quality/qa-reports/final-regression-20261107/run-20261107T204915Z
it("starts an owned pane without update prompts and with explicit sandbox", async () => {
  const env = { PATH: "/bin" };
  const runner = new TmuxRunner("thc-owned", env);
  expect(
    await runner.start(
      codexLaunch(
        { codexHome: "/home", executable: "/bin/codex", sandbox: "read-only" },
        "/work",
        "thc-marker",
      ),
    ),
  ).toEqual(identity);
  expect(state.environments[0]).toEqual(env);
  expect(state.calls[0]).toEqual([
    "-L",
    "thc-owned",
    "-f",
    "/dev/null",
    "new-session",
    "-d",
    "-s",
    "codex",
    "-x",
    "160",
    "-y",
    "40",
    "-c",
    "/work",
    "-e",
    "CODEX_HOME=/home",
    "-e",
    "CODEX_INTERNAL_ORIGINATOR_OVERRIDE=thc-marker",
    "/bin/codex",
    "--no-daemon",
    "-c",
    "check_for_update_on_startup=false",
    "-a",
    "never",
    "-s",
    "read-only",
  ]);
});
it("starts Codex with the requested model and effort as config overrides", async () => {
  const options = {
    codexHome: "/home",
    executable: "/bin/codex",
    sandbox: "read-only" as const,
  };
  const runner = new TmuxRunner("thc-owned");
  await runner.start(
    codexLaunch(
      { ...options, settings: { model: "gpt-test", effort: "low" } },
      "/work",
      "thc-marker",
    ),
  );
  expect(state.calls[0]?.slice(-4)).toEqual([
    "-c",
    'model="gpt-test"',
    "-c",
    'model_reasoning_effort="low"',
  ]);
  state.calls = [];
  await runner.start(
    codexLaunch(
      { ...options, settings: { effort: "low" } },
      "/work",
      "thc-marker",
    ),
  );
  expect(state.calls[0]?.slice(-4)).toEqual([
    "-s",
    "read-only",
    "-c",
    'model_reasoning_effort="low"',
  ]);
});
it("launches an Antigravity pane without Codex flags or ACP", async () => {
  state.executable = "/bin/agy";
  const env = { PATH: "/bin", HOME: "/owner" };
  const runner = new TmuxRunner("thc-owned", env);
  expect(
    await runner.start({
      cwd: "/work",
      session: "agy",
      argv: ["/bin/agy", "--mode", "auto"],
    }),
  ).toEqual({ ...identity, executable: "/bin/agy" });
  expect(state.calls).toEqual([
    [
      "-L",
      "thc-owned",
      "new-session",
      "-d",
      "-s",
      "agy",
      "-x",
      "160",
      "-y",
      "40",
      "-c",
      "/work",
      "/bin/agy",
      "--mode",
      "auto",
    ],
    [
      "-L",
      "thc-owned",
      "display-message",
      "-p",
      "-t",
      "agy",
      "#{pane_id} #{pane_pid}",
    ],
  ]);
  expect(state.environments[0]).toEqual(env);
});
it("refuses a replaced pane, executable, and reused pid before input", async () => {
  const runner = new TmuxRunner("owned");
  state.result = "%1 43";
  await expect(runner.key(identity, "Enter")).rejects.toThrow(
    "identity changed",
  );
  state.result = "%1 42";
  state.executable = "/bin/other";
  await expect(runner.capture(identity)).rejects.toThrow("identity changed");
  state.executable = "/bin/codex";
  state.stat = `42 (codex) ${Array(19).fill("0").join(" ")} 101`;
  await expect(runner.paste(identity, "hello")).rejects.toThrow(
    "identity changed",
  );
  expect(
    state.calls.every(
      (call) => !call.includes("send-keys") && !call.includes("paste-buffer"),
    ),
  ).toBe(true);
});
it("loads bracketed paste via stdin and checks tmux exit status", async () => {
  const env = { PATH: "/bin" };
  const runner = new TmuxRunner("owned", env);
  await runner.paste(identity, "first\nsecond");
  expect(state.input).toBe("first\nsecond");
  expect(
    state.environments[
      state.calls.findIndex((call) => call.includes("load-buffer"))
    ],
  ).toEqual(env);
  expect(state.calls).toContainEqual([
    "-L",
    "owned",
    "paste-buffer",
    "-d",
    "-p",
    "-t",
    "%1",
  ]);
  state.exit = 2;
  await expect(runner.load("data")).rejects.toThrow("exited 2");
  state.failure = true;
  await expect(runner.run("capture-pane")).rejects.toThrow("tmux failed");
});

it("does not mutate the pane when the caller closes during the asynchronous guard", async () => {
  const runner = new TmuxRunner("thc-owned");
  const closed = new Error("closed");
  const requireOpen = vi
    .fn()
    .mockImplementationOnce(() => undefined)
    .mockImplementation(() => {
      throw closed;
    });
  await expect(
    runner.paste(identity, "abandoned draft", requireOpen),
  ).rejects.toBe(closed);
  expect(state.calls.some((args) => args.includes("load-buffer"))).toBe(true);
  expect(state.calls.some((args) => args.includes("paste-buffer"))).toBe(false);
  await expect(runner.key(identity, "Enter", requireOpen)).rejects.toBe(closed);
  expect(state.calls.some((args) => args.includes("send-keys"))).toBe(false);
});

it("identifies a process that hides its /proc links by its command line", async () => {
  const runner = new TmuxRunner("owned");
  state.hidden = "EACCES";
  await expect(runner.guard(identity)).resolves.toBeUndefined();
  for (const cmdline of ["/bin/other\0", "codex\0", ""]) {
    state.cmdline = cmdline;
    await expect(runner.guard(identity)).rejects.toThrow();
  }
  state.cmdline = "/bin/codex\0";
  state.stat = `42 (codex) ${Array(19).fill("0").join(" ")} 101`;
  await expect(runner.guard(identity)).rejects.toThrow("identity changed");
});
it("does not fall back to the command line when the process is gone", async () => {
  state.hidden = "ENOENT";
  const runner = new TmuxRunner("owned");
  await expect(runner.guard(identity)).rejects.toThrow("hidden");
  await expect(runner.directory(identity)).rejects.toThrow("hidden");
});
it("asks tmux for the directory and variables that a process hides", async () => {
  const runner = new TmuxRunner("owned");
  await expect(runner.guardWorkspace(identity, "/work")).resolves.toBe(
    undefined,
  );
  await expect(runner.guardWorkspace(identity, "/other")).rejects.toThrow(
    "workspace changed",
  );
  state.hidden = "EPERM";
  state.result = "/started in\n";
  expect(await runner.directory(identity)).toBe("/started in");
  expect(state.calls.at(-1)).toContain("#{session_path}");
  state.result = "CODEX_HOME=/home\n";
  expect(await runner.sessionVariable(identity, "CODEX_HOME")).toBe(
    "CODEX_HOME=/home",
  );
  expect(state.calls.at(-1)).toEqual([
    "-L",
    "owned",
    "show-environment",
    "-t",
    "%1",
    "CODEX_HOME",
  ]);
});
