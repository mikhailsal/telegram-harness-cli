import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import * as claudeProcess from "../../src/adapters/claudecode/process.js";
import { stop } from "../../src/cli/admin.js";
import { defaults, type CliDependencies } from "../../src/cli/context.js";
import { readLockOwner } from "../../src/core/lock.js";
import { openStore } from "../../src/store/index.js";

const children: ChildProcessWithoutNullStreams[] = [];
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const child of children.splice(0))
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

/**
 * A bridge stand-in: holds the folder lock. On SIGTERM it releases the lock at
 * once and exits `shutdownMs` later (never when negative), like a bridge that
 * still flushes after its lease is gone. Resolves with the process id.
 */
function bridge(root: string, shutdownMs: number): Promise<number> {
  const module = pathToFileURL(join(process.cwd(), "src/core/lock.ts")).href;
  const code = `import { acquireDirectoryLock } from ${JSON.stringify(module)}; const lease = await acquireDirectoryLock(process.argv[1]); const delay = Number(process.argv[2]); process.on('SIGTERM', () => { if (delay >= 0) lease.release().then(() => setTimeout(() => process.exit(0), delay)); }); console.log('READY'); setInterval(() => {}, 1000);`;
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", code, root, String(shutdownMs)],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  children.push(child);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.stdout.once("data", () => {
      resolve(child.pid ?? 0);
    });
    child.once("exit", (code) => {
      reject(new Error(`child exited ${String(code)}`));
    });
  });
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "thc-stop-"));
  roots.push(root);
  let output = "";
  const deps: CliDependencies = {
    ...defaults(),
    stdout: (value) => {
      output += value;
    },
  };
  return { root, deps, output: () => output };
}

it("waits for the bridge process to exit, not only for its lock to be released", async () => {
  const { root, deps, output } = await fixture();
  const pid = await bridge(root, 300);
  await stop(root, deps);
  expect(await readLockOwner(root)).toBeUndefined();
  expect(() => process.kill(pid, 0)).toThrow();
  expect(output()).toBe("Stop requested.\nStopped.\n");
});

it("fails instead of reporting a stop that did not happen", async () => {
  const { root, deps, output } = await fixture();
  await bridge(root, -1);
  let clock = 0;
  deps.now = () => (clock += 10_000);
  deps.sleep = () => Promise.resolve();
  await expect(stop(root, deps)).rejects.toMatchObject({
    info: { code: "E_ALREADY_RUNNING", fix: "thc status" },
  });
  expect(output()).toBe("Stop requested.\n");
  expect(await readLockOwner(root)).toBeDefined();
});

it("says so when no bridge runs", async () => {
  const { root, deps, output } = await fixture();
  await stop(root, deps);
  expect(output()).toBe("Bridge is not running.\n");
});

async function saveClaudeWorker(root: string, directory = root): Promise<void> {
  const state = join(root, ".thc");
  await mkdir(state, { recursive: true });
  await writeFile(
    join(state, "config.json"),
    JSON.stringify({
      harness: "claudecode",
      token: { env: "THC_FIXTURE_TOKEN" },
      allowlist: [1],
      sandbox: "danger-full-access",
    }),
  );
  const store = openStore(join(state, "store.db"));
  try {
    store.putEntity({
      id: "project",
      directory,
      botId: "1",
      createdAt: "2026-01-01T00:00:00Z",
    });
    store.setCursor("entity-id", "project");
    store.setCursor(
      "claudecode-process",
      JSON.stringify({
        pid: 12345,
        start: "1",
        boot: "f6cd3ca0-548c-40ae-abea-f2b86169dd21",
        marker: "c746cbfd-104a-4021-b84b-ae209fafd006",
        group: true,
        scoped: true,
      }),
    );
  } finally {
    store.close();
  }
}

it.each(["running", "absent"])(
  "fails if a %s Claude bridge leaves an unverified worker",
  async (state) => {
    const { root, deps, output } = await fixture();
    await saveClaudeWorker(root);
    if (state === "running") await bridge(root, 0);
    const cleanup = vi
      .spyOn(claudeProcess, "stopClaudeWorker")
      .mockImplementation(async (owner) => {
        expect((await readLockOwner(root))?.pid).toBe(process.pid);
        throw new claudeProcess.ClaudeProcessCleanupError(owner.pid, {
          group: true,
        });
      });
    const stopped = stop(root, deps);
    await expect(stopped).rejects.toThrow("exit could not be verified");
    await expect(stopped).rejects.toMatchObject({
      info: { code: "E_DEPENDENCY" },
    });
    expect(cleanup).toHaveBeenCalledOnce();
    expect(await readLockOwner(root)).toBeUndefined();
    expect(output()).toBe(state === "running" ? "Stop requested.\n" : "");
  },
);

it("can stop an orphaned Claude worker with no bridge process", async () => {
  const { root, deps, output } = await fixture();
  await saveClaudeWorker(root);
  const cleanup = vi
    .spyOn(claudeProcess, "stopClaudeWorker")
    .mockResolvedValue(undefined);
  await stop(root, deps);
  expect(cleanup).toHaveBeenCalledOnce();
  expect(output()).toBe("Bridge is not running.\n");
});

it("refuses to stop a Claude worker recorded in a copied project store", async () => {
  const { root, deps, output } = await fixture();
  const original = await fixture();
  await saveClaudeWorker(root, original.root);
  const cleanup = vi
    .spyOn(claudeProcess, "stopClaudeWorker")
    .mockResolvedValue(undefined);
  await expect(stop(root, deps)).rejects.toMatchObject({
    info: { code: "E_DEPENDENCY" },
  });
  expect(cleanup).not.toHaveBeenCalled();
  expect(output()).toBe("");
});

it.each(["{", "[]", '{"harness":"claude"}'])(
  "still ends a leftover Claude worker when the configuration is %s",
  async (damaged) => {
    const { root, deps, output } = await fixture();
    await saveClaudeWorker(root);
    await writeFile(join(root, ".thc", "config.json"), damaged);
    const cleanup = vi
      .spyOn(claudeProcess, "stopClaudeWorker")
      .mockResolvedValue(undefined);
    await stop(root, deps);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(output()).toBe("Bridge is not running.\n");
  },
);

it("checks a leftover Freehand worker with a damaged configuration even if the Claude check fails", async () => {
  const { root, deps, output } = await fixture();
  await saveClaudeWorker(root);
  await writeFile(join(root, ".thc", "config.json"), "{");
  const store = openStore(join(root, ".thc", "store.db"));
  store.setCursor("claudecode-process", '{"group":true}');
  store.setCursor(
    "freehand-process",
    JSON.stringify({
      pid: 12346,
      start: "1",
      boot: "f6cd3ca0-548c-40ae-abea-f2b86169dd21",
      marker: "freehand-c746cbfd-104a-4021-b84b-ae209fafd006",
    }),
  );
  store.close();
  const cleanup = vi
    .spyOn(claudeProcess, "stopClaudeWorker")
    .mockResolvedValue(undefined);
  await expect(stop(root, deps)).rejects.toMatchObject({
    info: { code: "E_DEPENDENCY" },
    message: "Could not verify that the previous agent worker stopped",
  });
  expect(cleanup).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ pid: 12346 }),
  );
  expect(output()).toBe("");
});

it("has no worker to check without a configuration", async () => {
  const { root, deps, output } = await fixture();
  await saveClaudeWorker(root);
  await rm(join(root, ".thc", "config.json"));
  const cleanup = vi.spyOn(claudeProcess, "stopClaudeWorker");
  await stop(root, deps);
  expect(cleanup).not.toHaveBeenCalled();
  expect(output()).toBe("Bridge is not running.\n");
});
