import { spawn } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  chmod,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { parseConfig } from "../../src/core/config.ts";
import { AcpRpcError } from "../../src/adapters/agy-acp/transport.ts";
import {
  agyAutoApproves,
  agyHarness,
  agyProcessCursor,
  agySafety,
  agySettingsPath,
  openAgyAdapter,
  assertAgyProcessExited,
  probeAgyAcp,
  readAgySettings,
  recordAgyProcess,
} from "../../src/harnesses/agy.ts";
import { openStore } from "../../src/store/index.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

function config(
  sandbox: "read-only" | "workspace-write" | "danger-full-access",
) {
  return parseConfig({
    token: { env: "THC_ACP_TEST_BOT_TOKEN" },
    allowlist: [1],
    sandbox,
    harness: "agy",
  });
}
async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "thc-agy-harness-"));
  roots.push(value);
  return value;
}

it("adds the default ACP harness without changing Codex defaults", () => {
  const parsed = config("read-only");
  // protects=an existing Codex block and a new agy block both retain their documented defaults; fails_when=old configurations require an agy edit or agy starts in a different adapter mode; no_claim=an agy binary exists
  expect(parsed).toMatchObject({
    harness: "agy",
    agy: { adapter: "acp", executable: "agy" },
    codex: { adapter: "protocol", executable: "codex" },
  });
  expect(agyHarness.restartPolicy).toBe("resume-interrupted");
  expect(agyHarness.loginCommand?.(parsed)).toBe("agy acp --login");
});

it("classifies only the confirmed missing ACP session error as permanently lost", () => {
  // protects=only the observed -32002 and the saved external id can rotate an agy session; fails_when=a transient or another session is discarded; no_claim=the supervisor notice
  expect(
    agyHarness.sessionLost(
      new AcpRpcError("Session not found: session-1", -32002),
      "session-1",
      config("read-only"),
    ),
  ).toBe(true);
  expect(
    agyHarness.sessionLost(
      new AcpRpcError("Session not found: other", -32002),
      "session-1",
      config("read-only"),
    ),
  ).toBe(false);
  expect(
    agyHarness.sessionLost(
      new AcpRpcError("Session not found: session-1", -32603),
      "session-1",
      config("read-only"),
    ),
  ).toBe(false);
});

it("uses the documented shared settings path and refuses default-store auto approval outside full access", async () => {
  const home = await root();
  const path = agySettingsPath(home);
  await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });
  await writeFile(path, JSON.stringify({ toolPermission: "always-proceed" }));
  const settings = await readAgySettings(path);
  expect(agyAutoApproves(settings)).toBe(true);
  expect(() => agySafety(config("read-only"), home, settings)).toThrow(
    /toolPermission: "strict"/,
  );
  expect(agySafety(config("danger-full-access"), home, settings)).toMatchObject(
    {
      args: [],
      network: "open",
    },
  );
});

it("declines read-only edits and keeps workspace edits inside the real project root", async () => {
  const project = await root();
  const outside = await root();
  await symlink(outside, join(project, "escape"));
  const edit = (path: string) => ({
    kind: "edit" as const,
    name: "write_file",
    locations: [{ path }],
  });
  const readOnly = agySafety(config("read-only"), project, {
    toolPermission: "strict",
  });
  expect(readOnly.args).toEqual(["--sandbox"]);
  await expect(
    readOnly.allowTool(edit(join(project, "inside.txt"))),
  ).resolves.toBe(false);
  await expect(
    readOnly.allowTool({
      kind: "execute",
      name: "BypassSandbox",
      locations: [],
    }),
  ).resolves.toBe(false);
  await expect(
    readOnly.allowTool({
      kind: "execute",
      name: "shell",
      rawInput: { BypassSandbox: true },
      locations: [],
    }),
  ).resolves.toBe(false);
  const workspace = agySafety(config("workspace-write"), project, {
    toolPermission: "strict",
  });
  expect(workspace.args).toEqual([]);
  await expect(
    workspace.allowTool(edit(join(project, "inside.txt"))),
  ).resolves.toBe(true);
  await expect(
    workspace.allowTool(edit(join(project, "escape", "outside.txt"))),
  ).resolves.toBe(false);
  await expect(workspace.allowTool(edit("../outside.txt"))).resolves.toBe(
    false,
  );
  await expect(
    workspace.allowTool(edit(join(outside, "sibling.txt"))),
  ).resolves.toBe(false);
  await expect(
    workspace.allowTool({ kind: "execute", name: "shell", locations: [] }),
  ).resolves.toBe(true);
});

it("fails closed on malformed or non-strict settings for restricted modes", async () => {
  const home = await root();
  const path = agySettingsPath(home);
  await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });
  await writeFile(path, "not-json");
  await expect(readAgySettings(path)).rejects.toThrow(
    /Cannot read agy settings/,
  );
  expect(() =>
    agySafety(config("workspace-write"), home, {
      toolPermission: "unexpected",
    }),
  ).toThrow(/toolPermission: "strict"/);
  expect(() =>
    agySafety(config("workspace-write"), home, {
      toolPermission: "request-review",
    }),
  ).toThrow(/toolPermission: "strict"/);
  expect(
    agySafety(config("workspace-write"), home, {
      toolPermission: "strict",
    }),
  ).toMatchObject({ autoApprove: false, args: [] });
});

it("rejects write targets reached through a dangling link or parent traversal", async () => {
  const project = await root();
  const outside = await root();
  await symlink(join(outside, "missing.txt"), join(project, "dangling"));
  await symlink(outside, join(project, "outside"));
  const policy = agySafety(config("workspace-write"), project, {
    toolPermission: "strict",
  });
  const edit = (path: string) =>
    policy.allowTool({
      kind: "edit",
      name: "write_file",
      locations: [{ path }],
    });
  await expect(edit("dangling")).resolves.toBe(false);
  await expect(edit("outside/../target.txt")).resolves.toBe(false);
  await expect(edit("new/..notes")).resolves.toBe(true);
});

async function fakeAgyExecutable(directory: string): Promise<string> {
  const executable = join(directory, "fake-agy.js");
  await writeFile(
    executable,
    `#!/usr/bin/env node
let buffer = "";
process.stdin.on("data", (part) => {
  buffer += String(part);
  let line;
  while ((line = buffer.indexOf("\\n")) >= 0) {
    const message = JSON.parse(buffer.slice(0, line));
    buffer = buffer.slice(line + 1);
    let result = {};
    if (message.method === "initialize") result = { protocolVersion: 1 };
    if (message.method === "session/new") result = { sessionId: "fake-session", configOptions: [] };
    if (message.method === "session/resume") result = { sessionId: message.params.sessionId, configOptions: [] };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
  }
});
setInterval(() => {}, 1000);
`,
    { mode: 0o700 },
  );
  await chmod(executable, 0o700);
  return executable;
}

it("checks the selected policy before constructing a restricted ACP adapter", async () => {
  const directory = await root();
  const store = openStore(join(directory, "store"));
  try {
    await expect(
      openAgyAdapter(
        { directory, store, config: config("read-only") },
        join(directory, "missing-settings"),
      ),
    ).rejects.toThrow('toolPermission: "strict"');
    expect(store.getCursor(agyProcessCursor)).toBeUndefined();
  } finally {
    store.close();
  }
});

it("starts, persists, and restores the registered ACP harness with an owned fake process", async () => {
  const directory = await root();
  const settings = join(directory, "settings.json");
  await writeFile(settings, '{"toolPermission":"strict"}');
  const executable = await fakeAgyExecutable(directory);
  const store = openStore(join(directory, "store"));
  const configured = parseConfig({
    token: { env: "THC_ACP_TEST_BOT_TOKEN" },
    allowlist: [1],
    sandbox: "workspace-write",
    harness: "agy",
    agy: { executable },
  });
  const context = { directory, config: configured, store };
  try {
    const fresh = await openAgyAdapter(context, settings);
    const session = await fresh.newSession();
    agyHarness.persist(fresh, store, session.id);
    expect(JSON.parse(store.getCursor("adapter-descriptor") ?? "")).toEqual({
      kind: "acp",
      sessionId: "fake-session",
    });
    await fresh.close();
    await expect(assertAgyProcessExited(store)).resolves.toBeUndefined();

    const restored = await openAgyAdapter(context, settings);
    await expect(restored.newSession()).resolves.toEqual({
      id: "fake-session",
    });
    await restored.close();
  } finally {
    store.close();
  }
});

it("records no live-process recovery unless the same pid and start time still exist", async () => {
  const directory = await root();
  const store = openStore(join(directory, "store"));
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    const startTime = await procStartTime(child.pid ?? 0);
    store.setCursor(
      agyProcessCursor,
      JSON.stringify({ pid: child.pid, startTime }),
    );
    // protects=the bridge never claims an interrupted agy child is gone while its exact Linux process identity remains; fails_when=a live ACP child is ignored or a pid alone identifies it; no_claim=terminating a process
    await expect(assertAgyProcessExited(store)).rejects.toThrow(
      /still running/,
    );
    store.setCursor(
      agyProcessCursor,
      JSON.stringify({ pid: child.pid, startTime: "different" }),
    );
    await expect(assertAgyProcessExited(store)).resolves.toBeUndefined();
  } finally {
    store.close();
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => child.once("close", resolve));
  }
});

it("retains a bounded prior process identity while a fresh rotation overlaps", async () => {
  const directory = await root();
  const store = openStore(join(directory, "store"));
  const first = await liveChild();
  const second = await liveChild();
  const third = await liveChild();
  try {
    await recordAgyProcess(store, first.pid ?? 0);
    await recordAgyProcess(store, second.pid ?? 0);
    // protects=a rotation retains the old child rather than replacing its marker, and a third overlapping child is refused; fails_when=a live old child disappears from recovery checks; no_claim=the supervisor's rotation ordering
    await expect(assertAgyProcessExited(store)).rejects.toThrow(
      /still running/,
    );
    await expect(recordAgyProcess(store, third.pid ?? 0)).rejects.toThrow(
      /previous agy ACP process/,
    );
  } finally {
    store.close();
    await Promise.all([first, second, third].map(stopChild));
  }
});

it("runs the ACP initialize probe against only a local fake and removes the configured bot token", async () => {
  const directory = await root();
  const executable = join(directory, "agy-probe.js");
  await writeFile(
    executable,
    `#!/usr/bin/env node
if (process.argv[2] !== "acp" || process.argv[3] !== "--disable-telemetry") process.exit(2);
if (process.env.THC_ACP_TEST_BOT_TOKEN || process.env.THC_ACP_TEST_PRESERVED !== "yes") process.exit(3);
process.stdin.once("data", (line) => {
  const message = JSON.parse(String(line));
  if (message.method !== "initialize") process.exit(4);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } }) + "\\n");
});
setInterval(() => {}, 1000);
`,
    { mode: 0o700 },
  );
  await chmod(executable, 0o700);
  const stderrPath = join(directory, "probe.stderr");
  try {
    await probeAgyAcp({
      executable,
      directory,
      stderrPath,
      env: {
        PATH: dirname(process.execPath),
        THC_ACP_TEST_BOT_TOKEN: "secret",
        THC_ACP_TEST_PRESERVED: "yes",
      },
      botTokenEnv: "THC_ACP_TEST_BOT_TOKEN",
    });
  } catch (error) {
    throw new Error(`Probe stderr: ${await readFile(stderrPath, "utf8")}`, {
      cause: error,
    });
  }
});

async function procStartTime(pid: number): Promise<string> {
  const stat = await readFile(`/proc/${String(pid)}/stat`, "utf8");
  const close = stat.lastIndexOf(")");
  const value = stat
    .slice(close + 2)
    .trim()
    .split(/\s+/u)[19];
  if (!value) throw new Error("Missing Linux process start time");
  return value;
}
async function liveChild() {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  return child;
}
async function stopChild(child: ReturnType<typeof spawn>): Promise<void> {
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => child.once("close", resolve));
}
