import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { runAgyTerminal } from "../../src/cli/agy-terminal.js";
import {
  processIdentity,
  requestAgyAttach,
  updateAgyAttach,
} from "../../src/core/agy-attach.js";

const launcher = fileURLToPath(
  new URL("../../dist/cli/agy-terminal.js", import.meta.url),
);

it("launches the terminal only after its own process is recorded in the handoff", async () => {
  const directory = mkdtempSync(join(tmpdir(), "thc-terminal-"));
  mkdirSync(join(directory, ".thc"));
  const marker = join(directory, "launched");
  try {
    const request = await requestAgyAttach(directory, false);
    await updateAgyAttach(directory, request.id, "parked");
    const child = spawn(
      process.execPath,
      [
        launcher,
        directory,
        request.id,
        process.execPath,
        "-e",
        'require("node:fs").writeFileSync(process.argv[1], "ran")',
        marker,
      ],
      { stdio: "ignore" },
    );
    const done = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    try {
      await setTimeout(100);
      expect(existsSync(marker)).toBe(false);
      const terminal = child.pid ? await processIdentity(child.pid) : undefined;
      if (!terminal) throw new Error("Expected a waiting terminal launcher");
      expect(
        await updateAgyAttach(directory, request.id, "running", terminal),
      ).toBe(true);
      expect(await done).toBe(0);
      expect(existsSync(marker)).toBe(true);
    } finally {
      if (child.exitCode === null) child.kill();
      await done.catch(() => undefined);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("refuses a cancelled handoff and preserves the granted executable arguments", async () => {
  const directory = mkdtempSync(join(tmpdir(), "thc-terminal-"));
  mkdirSync(join(directory, ".thc"));
  try {
    const request = await requestAgyAttach(directory, false);
    const argv = [directory, request.id, "agy", "--conversation", "s"];
    const replace = vi.fn<NonNullable<typeof process.execve>>();
    await expect(runAgyTerminal([], replace)).rejects.toThrow(
      "Invalid attach invocation",
    );
    const owner = await processIdentity(process.pid);
    if (!owner) throw new Error("The test process has no identity");
    await updateAgyAttach(directory, request.id, "parked");
    await updateAgyAttach(directory, request.id, "running", owner);
    await runAgyTerminal(argv, replace);
    expect(replace).toHaveBeenCalledWith(
      "/bin/sh",
      ["sh", "-c", 'exec "$@"', "thc-attach", "agy", "--conversation", "s"],
      expect.any(Object),
    );
    await updateAgyAttach(directory, request.id, "resume");
    expect(await updateAgyAttach(directory, request.id, "running", owner)).toBe(
      false,
    );
    await expect(runAgyTerminal(argv, replace)).rejects.toThrow("ended before");
    expect(replace).toHaveBeenCalledOnce();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
