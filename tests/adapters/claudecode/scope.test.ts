import { readFile } from "node:fs/promises";
import { beforeEach, expect, it, vi } from "vitest";
import {
  claudeScopeExited,
  confirmClaudeScope,
  scopedClaudeCommand,
  stopClaudeScope,
} from "../../../src/adapters/claudecode/scope.js";

const exec = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  return {
    ...original,
    execFile: Object.assign(vi.fn(), { [promisify.custom]: exec }),
  };
});
vi.mock("node:fs/promises", () => ({ readFile: vi.fn() }));

const marker = "bdf9f7c6-2532-4f5e-adc2-2adb516d13aa";
const unit = `thc-claude-${marker}.scope`;
const cgroup = `/user.slice/user-1000.slice/user@1000.service/app.slice/${unit}`;
const gone = "LoadState=not-found\nActiveState=inactive\n";
const loaded = (state: string, group: string) =>
  `ControlGroup=${group}\nLoadState=loaded\nActiveState=${state}\n`;

beforeEach(() => {
  exec.mockReset();
  vi.mocked(readFile).mockReset();
});

it("executes the original Claude command inside its unique transient user scope", () => {
  const args = ["--setting-sources", "user,project,local"];
  expect(scopedClaudeCommand(marker, "/bin/claude", args)).toEqual({
    command: "/usr/bin/systemd-run",
    args: [
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      "--no-ask-password",
      `--unit=${unit}`,
      "--property=KillMode=control-group",
      "--property=TimeoutStopSec=1s",
      "--",
      "/bin/claude",
      ...args,
    ],
  });
});

it("gives another agent's worker its own unit name", () => {
  expect(
    scopedClaudeCommand(`freehand-${marker}`, "/bin/freehand", []).args,
  ).toContain(`--unit=thc-freehand-${marker}.scope`);
});

it.each(["*", `${marker}\n`])(
  "rejects malformed markers before invoking a systemd command",
  async (invalid) => {
    expect(() => scopedClaudeCommand(invalid, "/bin/claude", [])).toThrow(
      "Invalid Claude Code scope marker",
    );
    await expect(claudeScopeExited(invalid)).resolves.toBe(false);
    await expect(stopClaudeScope(invalid)).rejects.toThrow(
      "exit could not be verified",
    );
    expect(exec).not.toHaveBeenCalled();
  },
);

it("verifies the worker PID belongs to the exact unified cgroup", async () => {
  vi.mocked(readFile).mockResolvedValueOnce(`1:name=systemd:/\n0::${cgroup}\n`);

  await expect(confirmClaudeScope(42, marker)).resolves.toBeUndefined();
  expect(readFile).toHaveBeenCalledWith("/proc/42/cgroup", "utf8");
});

it.each([
  `1:name=systemd:${cgroup}\n`,
  `0::/user.slice/unrelated-${unit}\n`,
  `0::${cgroup}/another.scope\n`,
])("rejects a worker outside the exact unified scope", async (proc) => {
  vi.mocked(readFile).mockResolvedValueOnce(proc);

  await expect(confirmClaudeScope(42, marker)).rejects.toThrow("cgroup v2");
});

it.each([
  { stdout: gone, exited: true },
  { stdout: loaded("inactive", ""), exited: true },
  { stdout: loaded("failed", ""), exited: true },
  { stdout: loaded("failed", cgroup), exited: false },
  { stdout: loaded("active", cgroup), exited: false },
  { stdout: "LoadState=loaded\nActiveState=inactive\n", exited: false },
  { stdout: `${gone}ActiveState=active\n`, exited: false },
  { stdout: `${gone}ControlGroup=${cgroup}\n`, exited: false },
])(
  "checks scope exit from explicit manager properties ($#)",
  async ({ stdout, exited }) => {
    exec.mockResolvedValueOnce({ stdout });

    await expect(claudeScopeExited(marker)).resolves.toBe(exited);
  },
);

it("stops the exact owned scope and rechecks exit after concurrent collection", async () => {
  exec
    .mockResolvedValueOnce({ stdout: loaded("active", cgroup) })
    .mockRejectedValueOnce(new Error("Unit has already been collected"))
    .mockResolvedValueOnce({ stdout: gone });

  await expect(stopClaudeScope(marker)).resolves.toBeUndefined();
  const common = ["--user", "--no-pager", "--no-ask-password"];
  const show = [
    ...common,
    "--all",
    "--property=LoadState,ActiveState,ControlGroup",
    "show",
    "--",
    unit,
  ];
  const options = { timeout: 5_000, killSignal: "SIGKILL" };
  expect(exec).toHaveBeenNthCalledWith(1, "/usr/bin/systemctl", show, options);
  expect(exec).toHaveBeenNthCalledWith(
    2,
    "/usr/bin/systemctl",
    [...common, "stop", "--", unit],
    options,
  );
  expect(exec).toHaveBeenNthCalledWith(3, "/usr/bin/systemctl", show, options);
});

it("keeps the exit guard when processes remain after stop", async () => {
  exec
    .mockResolvedValueOnce({ stdout: loaded("active", cgroup) })
    .mockResolvedValueOnce({ stdout: "" })
    .mockResolvedValueOnce({ stdout: loaded("failed", cgroup) });

  await expect(stopClaudeScope(marker)).rejects.toThrow(
    "exit could not be verified",
  );
});

it("leaves a mismatched control group intact", async () => {
  exec.mockResolvedValue({ stdout: loaded("active", `/unrelated-${unit}`) });

  await expect(stopClaudeScope(marker)).rejects.toThrow(
    "exit could not be verified",
  );
  expect(exec).toHaveBeenCalledTimes(1);
});

it("keeps the exit guard when manager queries fail", async () => {
  exec.mockRejectedValue(
    Object.assign(new Error("Failed to connect to bus"), { stdout: gone }),
  );

  await expect(claudeScopeExited(marker)).resolves.toBe(false);
  await expect(stopClaudeScope(marker)).rejects.toThrow(
    "exit could not be verified",
  );
  expect(exec).toHaveBeenCalledTimes(2);
});
