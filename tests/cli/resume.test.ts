import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { CommandResult } from "../../src/cli/context.js";
import { run, type CliDependencies } from "../../src/cli/main.js";
import {
  adoptFreehandSession,
  currentFreehandSession,
} from "../../src/harnesses/freehand.js";
import { openStore, type Store } from "../../src/store/index.js";
import { bridge, killBridges } from "./bridge-process.js";

const created = "2026-01-01T00:00:00Z";
const first = "20270102-101500-aaaaaa";
const second = "20270102-111500-bbbbbb";
let directory: string;
let output: string;
let errors: string;
let calls: string[];
let deps: Partial<CliDependencies>;

function inStore<T>(action: (store: Store) => T): T {
  const store = openStore(join(directory, ".thc", "store.db"));
  try {
    return action(store);
  } finally {
    store.close();
  }
}
const current = () => inStore((store) => currentFreehandSession(store)?.id);
const sessionPath = (id: string) =>
  join(directory, "home", ".freehand", "sessions", id);
async function terminalSession(id: string, workdir = directory) {
  await mkdir(join(sessionPath(id), ".state"), { recursive: true });
  await writeFile(
    join(sessionPath(id), "config.json"),
    JSON.stringify({ workdir }),
  );
}
async function configure(harness: string) {
  await writeFile(
    join(directory, ".thc", "config.json"),
    JSON.stringify({
      token: { env: "THC_TEST_BOT_TOKEN" },
      allowlist: [1],
      sandbox: "danger-full-access",
      harness,
    }),
  );
}
function startTurn() {
  inStore((store) => {
    store.createTurn({
      id: "turn",
      entityId: "project",
      source: "telegram",
      createdAt: created,
    });
    store.transitionTurn("turn", "queued", "submitting", {
      sessionId: store.getCursor("active-session") ?? null,
      updatedAt: created,
    });
  });
}
/** systemctl for a unit whose main process is `pid`. */
function service(pid: number) {
  deps.exec = (_file, args): Promise<CommandResult> => {
    calls.push(args[1] ?? "");
    if (args.includes("stop")) process.kill(pid, "SIGTERM");
    const stdout = `ActiveState=active\nMainPID=${String(pid)}\n`;
    return Promise.resolve({ stdout, stderr: "" });
  };
}

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), "thc-resume-")));
  await mkdir(join(directory, ".thc"));
  await configure("freehand");
  inStore((store) => {
    store.putEntity({
      id: "project",
      directory,
      botId: "1",
      createdAt: created,
    });
    store.setCursor("entity-id", "project");
  });
  [output, errors, calls] = ["", "", []];
  deps = {
    cwd: directory,
    home: join(directory, "home"),
    env: {},
    stdout: (value) => (output += value),
    stderr: (value) => (errors += value),
    exec: () => Promise.reject(new Error("no systemd")),
  };
});
afterEach(async () => {
  killBridges();
  await rm(directory, { recursive: true, force: true });
});

it("continues a terminal conversation and closes the previous one", async () => {
  await terminalSession(first);
  await terminalSession(second);
  expect(await run(["resume", first], deps)).toBe(0);
  expect(output).toContain("start it with thc init");
  const before = inStore((store) => store.getCursor("active-session") ?? "");

  output = "";
  expect(await run(["resume", "20270102-11", "--json"], deps)).toBe(0);
  expect(JSON.parse(output)).toEqual({ session: second, running: false });
  inStore((store) => {
    expect(currentFreehandSession(store)).toEqual({
      id: second,
      path: sessionPath(second),
    });
    expect(store.getSession(before)?.endedAt).toBeTruthy();
    const active = store.getSession(store.getCursor("active-session") ?? "");
    expect(active).toMatchObject({ harness: "freehand-print", endedAt: null });
    expect(store.getCursor("harness-switch")).toBe("");
  });
});

it("restarts a running service and leaves it alone for the same conversation", async () => {
  await terminalSession(first);
  const running = await bridge(directory);
  service(running.pid);
  expect(await run(["resume", first, "--json"], deps)).toBe(0);
  expect(JSON.parse(output)).toEqual({ session: first, running: true });
  expect(calls).toEqual(["show", "show", "stop", "start"]);
  expect(running.terms()).toBe(1);

  calls = [];
  expect(await run(["resume", first], deps)).toBe(0);
  expect(calls).toEqual([]);
});

it("does not stop a bridge that it cannot start again", async () => {
  await terminalSession(first);
  const running = await bridge(directory);
  expect(await run(["resume", first], deps)).toBe(3);
  expect(errors).toContain("Run thc stop");
  expect(running.terms()).toBe(0);
  expect(current()).toBeUndefined();
});

it("does not interrupt a task of the bridge", async () => {
  await terminalSession(first);
  await terminalSession(second);
  expect(await run(["resume", first], deps)).toBe(0);
  startTurn();
  const running = await bridge(directory);
  service(running.pid);
  expect(await run(["resume", second], deps)).toBe(3);
  expect(errors).toContain("while a task is active");
  expect(calls).toEqual(["show"]);
  expect(current()).toBe(first);
});

it("keeps the previous conversation when the change cannot be saved", async () => {
  await terminalSession(first);
  expect(await run(["resume", first], deps)).toBe(0);
  startTurn();
  inStore((store) => {
    const session = { id: second, path: sessionPath(second) };
    expect(() => {
      adoptFreehandSession(store, session, created);
    }).toThrow("state changed");
  });
  expect(current()).toBe(first);
});

it("refuses a conversation that it cannot continue", async () => {
  await terminalSession(first);
  await terminalSession(second, tmpdir());
  for (const [id, reason] of [
    ["20280101", "has no conversation 20280101"],
    ["2027", "2 Freehand conversations start with 2027"],
    [second, "works in another folder"],
  ] as const) {
    errors = "";
    expect(await run(["resume", id], deps)).toBe(2);
    expect(errors).toContain(reason);
  }
  await writeFile(join(sessionPath(first), "config.json"), "{");
  expect(await run(["resume", first], deps)).toBe(2);
  expect(errors).toContain("cannot be read");
  expect(await run(["resume"], deps)).toBe(2);
  expect(current()).toBeUndefined();
});

it("refuses a conversation while a task runs in the terminal", async () => {
  await terminalSession(first);
  const lock = join(sessionPath(first), ".state", "session.lock");
  const holder = spawn("flock", [
    "--no-fork",
    lock,
    "sh",
    "-c",
    "echo held; exec sleep 60",
  ]);
  try {
    await new Promise((resolve) => holder.stdout.once("data", resolve));
    expect(await run(["resume", first], deps)).toBe(2);
    expect(errors).toContain("A task is running");
  } finally {
    holder.kill("SIGKILL");
  }
});

it("needs Freehand and a bridge that has run here", async () => {
  await terminalSession(first);
  await rm(join(directory, ".thc", "store.db"));
  expect(await run(["resume", first], deps)).toBe(3);
  expect(errors).toContain("has not run in this folder yet");
  await configure("codex");
  expect(await run(["resume", first], deps)).toBe(4);
  expect(errors).toContain("does not support Codex");
});
