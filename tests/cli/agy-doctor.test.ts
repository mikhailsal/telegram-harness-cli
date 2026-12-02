import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { diagnoseAgy, verifyAgy } from "../../src/cli/agy.js";
import type { CliDependencies } from "../../src/cli/context.js";
import { parseConfig } from "../../src/core/config.js";

let directory = "";
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
});
function config() {
  return parseConfig({
    token: { env: "BOT" },
    allowlist: [1],
    sandbox: "danger-full-access",
    harness: "agy",
  });
}
function deps(
  exec: CliDependencies["exec"],
  probe?: CliDependencies["probeAgy"],
): CliDependencies {
  return {
    env: { BOT: "hidden" },
    home: join(directory, "home"),
    exec,
    ...(probe ? { probeAgy: probe } : {}),
    packageRoot: directory,
    cwd: directory,
    stdout: () => undefined,
    stderr: () => undefined,
    readInput: () => Promise.resolve(""),
    isTTY: false,
    now: () => 0,
    sleep: () => Promise.resolve(),
  };
}
it("reports unavailable and expired-login ACP checks without starting a real agent", async () => {
  directory = mkdtempSync(join(tmpdir(), "thc-agy-doctor-"));
  const absent = deps(() => Promise.reject(new Error("missing")));
  expect(await diagnoseAgy(config(), directory, absent)).toMatchObject({
    agy: false,
    acp: "unavailable",
  });
  const auth = deps(
    () => Promise.resolve({ stdout: "1.5.20", stderr: "" }),
    () => Promise.reject(new Error("Authentication required")),
  );
  expect(await diagnoseAgy(config(), directory, auth)).toMatchObject({
    acp: "sign-in required: agy acp --login",
  });
  await expect(verifyAgy(config(), directory, auth)).rejects.toMatchObject({
    info: { what: "Antigravity sign-in is required" },
  });
});
