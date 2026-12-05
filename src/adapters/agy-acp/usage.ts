import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { UsageGroup, UsageWindow } from "../contract.ts";
import type { AcpProcessOptions } from "./transport.ts";

const exec = promisify(execFile);

const bucket = z.object({
  id: z.string(),
  remaining_fraction: z.number().min(0).max(1),
  reset_time: z.iso.datetime({ offset: true }).nullish(),
});
const response = z.object({
  status: z.literal("SUCCESS"),
  command: z.object({
    name: z.literal("usage"),
    data: z.object({
      groups: z.array(z.object({ name: z.string(), buckets: z.array(bucket) })),
    }),
  }),
});
const durationBySuffix = [
  ["-5h", 5 * 60],
  ["-weekly", 7 * 24 * 60],
] as const;

function windowFromBucket(item: z.infer<typeof bucket>): UsageWindow {
  const durationMinutes = durationBySuffix.find(([suffix]) =>
    item.id.endsWith(suffix),
  )?.[1];
  const resetsAt = item.reset_time ? Date.parse(item.reset_time) : 0;
  return {
    usedPercent: (1 - item.remaining_fraction) * 100,
    durationMinutes,
    label: durationMinutes === undefined ? item.id : undefined,
    resetsAt: resetsAt > 0 ? resetsAt : undefined,
  };
}

export async function readAgyUsage(
  options: AcpProcessOptions,
  signal: AbortSignal,
): Promise<UsageGroup[]> {
  const { stdout } = await runUsage(options, ["usage", "--json"], signal).catch(
    (error: unknown) => {
      if (!missingUsageCommand(error)) throw error;
      // Older ACP versions expose the same quota data through the built-in slash command.
      return runUsage(
        options,
        ["-p", "/usage", "--output-format", "json"],
        signal,
      );
    },
  );
  const { command } = response.parse(JSON.parse(stdout) as unknown);
  return command.data.groups
    .filter(({ buckets }) => buckets.length > 0)
    .map(({ name, buckets }) => ({
      label: name,
      windows: buckets.map(windowFromBucket),
    }));
}

function runUsage(
  { executable, cwd, env }: AcpProcessOptions,
  args: string[],
  signal: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  signal.throwIfAborted();
  const result = exec(executable, args, {
    cwd,
    env,
    maxBuffer: 256 * 1024,
    killSignal: "SIGKILL",
  });
  // Node's execFile abort always sends SIGTERM. Kill the quota child and
  // close its pipes here so a hung executable cannot delay bridge shutdown.
  const abort = () => {
    result.child.kill("SIGKILL");
    result.child.stdout?.destroy();
    result.child.stderr?.destroy();
  };
  signal.addEventListener("abort", abort, { once: true });
  return result.finally(() => {
    signal.removeEventListener("abort", abort);
  });
}

function missingUsageCommand(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === 2 &&
    "stderr" in error &&
    typeof error.stderr === "string" &&
    error.stderr.includes('unexpected argument "usage"')
  );
}
