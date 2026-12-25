import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const scopeStates = new Set([
  "active",
  "activating",
  "deactivating",
  "failed",
  "inactive",
]);
const scopeUnavailable =
  "Claude Code requires a working systemd user scope with cgroup v2";
const scopeExitUnverified =
  "A previous Claude Code systemd scope is still running or its exit could not be verified. Check the scope and run thc doctor";

function scopeUnit(marker: string): string {
  const [, agent, id] =
    /^(freehand-)?([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/u.exec(
      marker,
    ) ?? [];
  if (!id) throw new Error("Invalid Claude Code scope marker");
  return `thc-${agent ?? "claude-"}${id}.scope`;
}

export function scopedClaudeCommand(
  marker: string,
  command: string,
  args: string[],
): { command: string; args: string[] } {
  return {
    command: "/usr/bin/systemd-run",
    args: [
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      "--no-ask-password",
      `--unit=${scopeUnit(marker)}`,
      "--property=KillMode=control-group",
      "--property=TimeoutStopSec=1s",
      "--",
      command,
      ...args,
    ],
  };
}

export async function confirmClaudeScope(
  pid: number,
  marker: string,
): Promise<void> {
  const unit = scopeUnit(marker);
  const cgroup = await readFile(`/proc/${String(pid)}/cgroup`, "utf8").catch(
    (cause: unknown) => {
      throw new Error(scopeUnavailable, { cause });
    },
  );
  const unified = cgroup.split("\n").find((line) => line.startsWith("0::/"));
  if (!unified?.endsWith(`/${unit}`)) throw new Error(scopeUnavailable);
}

async function systemctl(...args: string[]): Promise<string> {
  const { stdout } = await exec(
    "/usr/bin/systemctl",
    ["--user", "--no-pager", "--no-ask-password", ...args],
    { timeout: 5_000, killSignal: "SIGKILL" },
  );
  return stdout;
}

async function scopeState(unit: string): Promise<"gone" | "owned" | "unknown"> {
  const stdout = await systemctl(
    "--all",
    "--property=LoadState,ActiveState,ControlGroup",
    "show",
    "--",
    unit,
  );
  const properties = scopeProperties(stdout);
  if (!properties) return "unknown";
  const load = properties.get("LoadState");
  const active = properties.get("ActiveState");
  const group = properties.get("ControlGroup");
  if (load === "not-found" && active === "inactive" && (group ?? "") === "")
    return "gone";
  if (load !== "loaded" || active === undefined || !scopeStates.has(active))
    return "unknown";
  return loadedScopeState(unit, active, group);
}

function scopeProperties(stdout: string): Map<string, string> | undefined {
  const properties = new Map<string, string>();
  for (const line of stdout.replace(/\n$/u, "").split("\n")) {
    const [, name, value] =
      /^(LoadState|ActiveState|ControlGroup)=(.*)$/u.exec(line) ?? [];
    if (name === undefined || value === undefined || properties.has(name))
      return;
    properties.set(name, value);
  }
  return properties;
}

function loadedScopeState(
  unit: string,
  active: string,
  group: string | undefined,
): "gone" | "owned" | "unknown" {
  // A timed-out stop can report failure while processes still occupy the scope.
  if ((active === "inactive" || active === "failed") && group === "")
    return "gone";
  if (group?.startsWith("/") && group.endsWith(`/${unit}`)) return "owned";
  return "unknown";
}

export async function claudeScopeExited(marker: string): Promise<boolean> {
  try {
    return (await scopeState(scopeUnit(marker))) === "gone";
  } catch {
    return false;
  }
}

export async function stopClaudeScope(marker: string): Promise<void> {
  try {
    const unit = scopeUnit(marker);
    const state = await scopeState(unit);
    if (state === "gone") return;
    if (state === "owned") {
      // The scope can be collected between inspection and the stop request.
      await systemctl("stop", "--", unit).catch(() => undefined);
      if ((await scopeState(unit)) === "gone") return;
    }
  } catch (cause) {
    throw new Error(scopeExitUnverified, { cause });
  }
  throw new Error(scopeExitUnverified);
}
