import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, realpath } from "node:fs/promises";
import { expect, it } from "vitest";
import {
  descriptorSchema,
  guardLaunch,
} from "../../../src/adapters/agy-tmux/identity.ts";
import { liveProcess } from "../../../src/adapters/pane-process.ts";

const server = "thc-agy-967fdddb-0763-4ea3-9bfb-cbad454e408c";
it("accepts only the native pane process from the verified launch and detects its exit", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    env: { THC_AGY_TMUX_OWNER: server },
    stdio: "ignore",
  });
  const exited = once(child, "exit");
  const pid = String(child.pid);
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const startTime = stat
      .slice(stat.lastIndexOf(")") + 2)
      .trim()
      .split(/\s+/u)[19];
    const saved = descriptorSchema.parse({
      kind: "agy-tmux",
      sessionId: "967fdddb-0763-4ea3-9bfb-cbad454e408c",
      server,
      cwd: process.cwd(),
      pane: {
        paneId: "%3",
        pid,
        startTime,
        executable: await realpath(process.execPath),
      },
    });
    await expect(liveProcess(saved.pane)).resolves.toBe(true);
    await expect(liveProcess({ ...saved.pane, startTime: "0" })).resolves.toBe(
      false,
    );
    await expect(guardLaunch(saved, process.execPath)).resolves.toBeUndefined();
    await expect(guardLaunch(saved, "/bin/sh")).rejects.toThrow(
      "executable does not match",
    );
    await expect(
      guardLaunch(
        { ...saved, server: "thc-agy-532a6b9f-4012-4f8e-8c2a-dd553e34a00e" },
        process.execPath,
      ),
    ).rejects.toThrow("launch identity changed");
    child.kill();
    await exited;
    await expect(liveProcess(saved.pane)).resolves.toBe(false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
});
