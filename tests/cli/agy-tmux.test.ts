import { expect, it, vi } from "vitest";
import { diagnoseAgy, verifyAgy } from "../../src/cli/agy.js";
import { parseArguments } from "../../src/cli/arguments.js";
import { defaults, type CliDependencies } from "../../src/cli/context.js";
import { changesHarness, switchedConfig } from "../../src/cli/init-options.js";
import { harnessSwitchTarget } from "../../src/core/adapter.js";
import { parseConfig } from "../../src/core/config.js";
import { harnessDefinition } from "../../src/harnesses/registry.js";

const config = (adapter: "acp" | "tmux", sandbox = "danger-full-access") =>
  parseConfig({
    harness: "agy",
    agy: { adapter, executable: process.execPath },
    sandbox,
    token: { env: "THC_SYNTHETIC_TOKEN" },
    allowlist: [42],
  });

it("sets up and diagnoses tmux without ACP and omits the Telegram token from subprocesses", async () => {
  const probeAgy = vi
    .fn()
    .mockRejectedValue(new Error("ACP is forbidden in tmux mode"));
  const deps = {
    ...defaults(),
    env: { THC_SYNTHETIC_TOKEN: "test-value" },
    probeAgy,
    exec: vi.fn<CliDependencies["exec"]>((command) =>
      Promise.resolve({
        stdout: command === "tmux" ? "tmux 3.2a" : "1.5.27",
        stderr: "",
      }),
    ),
  };
  const tmux = config("tmux");
  await verifyAgy(tmux, deps.cwd, deps);
  expect(await diagnoseAgy(tmux, deps.cwd, deps)).toMatchObject({
    tmux: "tmux 3.2a",
    agySandbox: "supported",
  });
  expect(probeAgy).not.toHaveBeenCalled();
  expect(deps.exec).toHaveBeenCalledWith(
    "tmux",
    ["-V"],
    expect.objectContaining({ env: {} }),
  );
  await expect(
    verifyAgy(config("tmux", "read-only"), deps.cwd, deps),
  ).rejects.toThrow("requires danger-full-access");
});

it("treats switching ACP to tmux as a new session and fences the prior mode", () => {
  const acp = config("acp");
  const args = parseArguments([
    "init",
    "--harness",
    "agy",
    "--agy-adapter",
    "tmux",
  ]);
  expect(changesHarness(args, acp)).toBe(true);
  const tmux = switchedConfig(args, acp);
  if (!tmux) throw new Error("Expected a mode change");
  expect(harnessSwitchTarget(tmux)).toBe("agy:tmux");
  expect(harnessSwitchTarget(acp)).toBe("agy");
  expect(harnessDefinition(tmux).ownsSession("agy-acp")).toBe(false);
  expect(harnessDefinition(acp).ownsSession("agy-tmux")).toBe(false);
  expect(harnessDefinition(tmux).sessionKind(tmux)).toBe("agy-tmux");
});
