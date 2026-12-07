import { spawn } from "node:child_process";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import {
  claudeGroupExited,
  currentBoot,
  recordChild,
} from "../../../src/adapters/claudecode/process.js";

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
    child.stdin?.end();
    await exited;
    const record = vi.fn();
    expect(() => recordChild(pending.pid, boot, record)).toThrow();
    expect(record).toHaveBeenCalledWith(pending);
    expect(await claudeGroupExited(pending)).toBe(true);
  } finally {
    child.stdin?.end();
    await exited;
  }
});
