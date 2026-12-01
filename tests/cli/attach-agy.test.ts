import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { attach } from "../../src/cli/attach.js";
import type { Arguments } from "../../src/cli/arguments.js";
import type { CliDependencies } from "../../src/cli/context.js";
import { parseConfig } from "../../src/core/config.js";
import { readAgyAttach, updateAgyAttach } from "../../src/core/agy-attach.js";
import { openStore } from "../../src/store/index.js";

let directory = "";
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = "";
});

function session(): void {
  const store = openStore(join(directory, ".thc", "store.db"));
  store.putEntity({ id: "entity", directory, botId: "1", createdAt: "now" });
  store.putSession({
    id: "session",
    entityId: "entity",
    harness: "agy-acp",
    externalId: "conversation-1",
    startedAt: "now",
    endedAt: null,
  });
  store.setCursor("active-session", "session");
  store.close();
}
function argumentsFor(now = true): Arguments {
  return {
    command: "attach",
    positionals: [],
    flags: new Map(now ? [["now", true]] : []),
  };
}

it("waits for the bridge park, then runs the saved agy conversation without the bot token", async () => {
  directory = mkdtempSync(join(tmpdir(), "thc-attach-agy-"));
  mkdirSync(join(directory, ".thc"));
  session();
  const config = parseConfig({
    token: { env: "BOT_TOKEN" },
    allowlist: [1],
    sandbox: "danger-full-access",
    harness: "agy",
  });
  let parked = false;
  const deps = {
    env: { BOT_TOKEN: "1:secret", SAFE: "ok" },
    now: () => 0,
    sleep: async () => {
      if (parked) return;
      const handoff = await readAgyAttach(directory);
      if (!handoff) throw new Error("Attach did not request a handoff");
      parked = await updateAgyAttach(directory, handoff.id, "parked");
    },
    exec: async (
      file: string,
      args: string[],
      options?: Parameters<CliDependencies["exec"]>[2],
    ) => {
      expect(file).toBe(process.execPath);
      expect(args[0]).toMatch(/agy-terminal\.js$/u);
      expect(args.slice(1, 3)).toEqual([
        directory,
        (await readAgyAttach(directory))?.id,
      ]);
      expect(args.slice(3)).toEqual([
        "agy",
        "--mode",
        "auto",
        "--conversation",
        "conversation-1",
      ]);
      expect(options?.env).toMatchObject({ SAFE: "ok" });
      expect(options?.env?.BOT_TOKEN).toBeUndefined();
      await options?.onSpawn?.(process.pid);
      return { stdout: "", stderr: "" };
    },
  } as unknown as CliDependencies;
  await attach(argumentsFor(), deps, directory, config);

  expect((await readAgyAttach(directory))?.phase).toBe("resume");
});
