import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseConfig } from "../../src/core/config.ts";
import { agySafety } from "../../src/harnesses/agy.ts";

function safety(directory: string, sandbox: "read-only" | "workspace-write") {
  return agySafety(
    parseConfig({
      token: { env: "BOT" },
      allowlist: [1],
      harness: "agy",
      sandbox,
    }),
    directory,
    { toolPermission: "strict" },
  );
}

it("allows read requests but keeps file changes and mode switches restricted", async () => {
  const directory = await mkdtemp(join(tmpdir(), "thc-agy-permissions-"));
  try {
    await mkdir(join(directory, ".thc"));
    await symlink(join(directory, ".thc"), join(directory, "state-link"));
    const readOnly = safety(directory, "read-only");
    const workspace = safety(directory, "workspace-write");
    const locations = [{ path: "src/target" }];
    await expect(readOnly.allowTool({ kind: "read", locations })).resolves.toBe(
      true,
    );
    await expect(
      readOnly.allowTool({ kind: "delete", locations }),
    ).resolves.toBe(false);
    await expect(
      readOnly.allowTool({ kind: "other", locations }),
    ).resolves.toBe(false);
    await expect(
      workspace.allowTool({ kind: "delete", locations }),
    ).resolves.toBe(true);
    await expect(
      workspace.allowTool({ kind: "switch_mode", locations: [] }),
    ).resolves.toBe(false);
    await expect(
      workspace.allowTool({
        kind: "other",
        locations: [{ path: "../outside" }],
      }),
    ).resolves.toBe(false);
    await expect(
      workspace.allowTool({
        kind: "move",
        locations: [...locations, { path: "state-link/config.json" }],
      }),
    ).resolves.toBe(false);
    await expect(
      workspace.allowTool({
        kind: "edit",
        locations: [{ path: ".thc/config.json" }],
      }),
    ).resolves.toBe(false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
