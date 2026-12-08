import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { afterEach, expect, it, vi } from "vitest";
import {
  claudeGroupExited,
  ClaudeProcessCleanupError,
  claudeWorkerMarker,
  currentBoot,
  recordChild,
  stopClaudeGroup,
  type ClaudeOwner,
} from "../../../src/adapters/claudecode/process.js";
import { processState } from "../../fakes/claudecode.js";

vi.mock("node:fs/promises", { spy: true });

afterEach(() => {
  vi.mocked(readFile).mockReset();
  vi.restoreAllMocks();
});

const orphanLeader = String.raw`
const { spawn } = require("node:child_process");
const tool = spawn(process.execPath, ["-e", [
  "process.on('SIGTERM', () => {});",
  "setTimeout(() => process.exit(0), 15000);",
  "process.stdout.write('ready');",
].join("")], { stdio: ["ignore", "pipe", "ignore"] });
tool.stdout.once("data", () => process.stdout.write(String(tool.pid) + "\n"));
process.stdin.once("end", () => process.exit(0));
process.stdin.resume();
`;

async function withOrphan(
  test: (owner: ClaudeOwner, toolPid: number) => Promise<void>,
): Promise<void> {
  const marker = randomUUID();
  const leader = spawn(process.execPath, ["-e", orphanLeader], {
    detached: true,
    env: { ...process.env, [claudeWorkerMarker]: marker },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const exited = once(leader, "exit");
  const lines = createInterface({ input: leader.stdout });
  let owner: ClaudeOwner | undefined;
  try {
    if (leader.pid === undefined) throw new Error("Missing fixture leader");
    owner = recordChild(leader.pid, currentBoot(), vi.fn(), marker);
    const output: unknown = await Promise.race([
      once(lines, "line"),
      exited.then(() => undefined),
    ]);
    if (!Array.isArray(output) || typeof output[0] !== "string")
      throw new Error("Missing fixture tool");
    const toolPid = Number(output[0]);
    expect(toolPid).toBeGreaterThan(0);
    leader.stdin.end();
    await exited;
    await test(owner, toolPid);
  } finally {
    lines.close();
    leader.stdin.end();
    await exited;
    if (owner) await stopClaudeGroup(owner);
  }
}

async function denyProcRead(path: string): Promise<void> {
  const { readFile: nativeRead } =
    await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    );
  vi.mocked(readFile).mockImplementation((...args) =>
    args[0] === path
      ? Promise.reject(
          Object.assign(new Error("procfs fixture"), { code: "EACCES" }),
        )
      : nativeRead(...args),
  );
}

it("records an unverified launch and blocks reuse until the group exits", async () => {
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  const exited = once(child, "exit");
  try {
    await once(child, "spawn");
    if (child.pid === undefined) throw new Error("Missing fixture PID");
    const boot = currentBoot();
    const pending = { boot, pid: child.pid, start: null };
    expect(await claudeGroupExited(pending)).toBe(false);
    expect(await claudeGroupExited({ ...pending, boot: "previous" })).toBe(
      true,
    );
    child.stdin.end();
    await exited;
    const record = vi.fn();
    expect(() => recordChild(pending.pid, boot, record)).toThrow();
    expect(record).toHaveBeenCalledWith(pending);
    vi.mocked(readdir).mockClear();
    expect(await claudeGroupExited(pending)).toBe(true);
    expect(readdir).not.toHaveBeenCalled();
  } finally {
    child.stdin.end();
    await exited;
  }
});

it("drains verified tool processes after their group leader is reaped", async () => {
  await withOrphan(async (owner, toolPid) => {
    expect(await processState(owner.pid)).toBeUndefined();
    expect(await claudeGroupExited(owner)).toBe(false);

    await stopClaudeGroup(owner);

    expect([undefined, "Z", "X"]).toContain(await processState(toolPid));
    expect(await claudeGroupExited(owner)).toBe(true);
  });
});

it("keeps the launch guard closed when a live group is missing from a procfs scan", async () => {
  await withOrphan(async (owner) => {
    vi.mocked(readdir).mockResolvedValueOnce([]);
    expect(await claudeGroupExited(owner)).toBe(false);
  });
});

it("keeps the launch guard closed when procfs shows a zombie but the group exists", async () => {
  await withOrphan(async (owner, toolPid) => {
    const member = String(toolPid);
    const stat = await readFile(`/proc/${member}/stat`, "utf8");
    vi.mocked<(path: string) => Promise<string[]>>(
      readdir,
    ).mockResolvedValueOnce([member]);
    vi.mocked(readFile)
      .mockRejectedValueOnce(
        Object.assign(new Error("reaped leader"), { code: "ENOENT" }),
      )
      .mockResolvedValueOnce(stat.replace(/\) [A-Z] /u, ") Z "));
    expect(await claudeGroupExited(owner)).toBe(false);
  });
});

it.each(["legacy", "wrong-marker", "unverified"] as const)(
  "leaves an orphaned group intact when its %s identity cannot prove ownership",
  async (kind) => {
    await withOrphan(async (owner, toolPid) => {
      const candidate: ClaudeOwner = { ...owner };
      if (kind === "legacy") delete candidate.marker;
      if (kind === "wrong-marker") candidate.marker = randomUUID();
      if (kind === "unverified") candidate.start = null;

      await expect(stopClaudeGroup(candidate)).rejects.toBeInstanceOf(
        ClaudeProcessCleanupError,
      );
      expect([undefined, "Z", "X"]).not.toContain(await processState(toolPid));
    });
  },
);

it("ignores inaccessible unrelated proc entries while draining an owned group", async () => {
  await withOrphan(async (owner, toolPid) => {
    await denyProcRead(`/proc/${String(process.pid)}/stat`);
    expect(await claudeGroupExited(owner)).toBe(false);
    await stopClaudeGroup(owner);

    expect([undefined, "Z", "X"]).toContain(await processState(toolPid));
  });
});

it("refuses cleanup when access to the recorded leader cannot be checked", async () => {
  await withOrphan(async (owner, toolPid) => {
    await denyProcRead(`/proc/${String(owner.pid)}/stat`);
    try {
      await expect(stopClaudeGroup(owner)).rejects.toBeInstanceOf(
        ClaudeProcessCleanupError,
      );
      expect([undefined, "Z", "X"]).not.toContain(await processState(toolPid));
    } finally {
      vi.mocked(readFile).mockReset();
    }
  });
});

it("refuses orphan cleanup if the member's ownership marker is unreadable", async () => {
  await withOrphan(async (owner, toolPid) => {
    await denyProcRead(`/proc/${String(toolPid)}/environ`);
    try {
      await expect(stopClaudeGroup(owner)).rejects.toBeInstanceOf(
        ClaudeProcessCleanupError,
      );
      expect([undefined, "Z", "X"]).not.toContain(await processState(toolPid));
    } finally {
      vi.mocked(readFile).mockReset();
    }
  });
});
