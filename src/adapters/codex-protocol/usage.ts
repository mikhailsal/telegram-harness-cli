import { z } from "zod";
import type { UsageGroup, UsageWindow } from "../contract.ts";
import type { ProtocolTransport } from "./transport.ts";

const quotaWindow = z
  .object({
    usedPercent: z.number().nonnegative(),
    windowDurationMins: z.number().int().positive().nullish(),
    resetsAt: z.number().int().max(8_640_000_000_000).nullish(),
  })
  .transform(({ usedPercent, windowDurationMins, resetsAt }): UsageWindow => ({
    usedPercent,
    durationMinutes: windowDurationMins ?? undefined,
    resetsAt: resetsAt && resetsAt > 0 ? resetsAt * 1000 : undefined,
  }));

const snapshot = z.object({
  limitId: z.string().nullish(),
  limitName: z.string().nullish(),
  primary: quotaWindow.nullish(),
  secondary: quotaWindow.nullish(),
});
const response = z.object({
  rateLimits: snapshot,
  rateLimitsByLimitId: z.record(z.string(), snapshot).nullish(),
});

function group(limit: z.infer<typeof snapshot>, key?: string): UsageGroup {
  return {
    label: limit.limitName ?? limit.limitId ?? key,
    windows: [limit.primary, limit.secondary].filter(
      (window) => window != null,
    ),
  };
}

export async function readCodexUsage(
  transport: ProtocolTransport,
  signal: AbortSignal,
): Promise<UsageGroup[]> {
  const { rateLimits, rateLimitsByLimitId } = response.parse(
    await transport.call("account/rateLimits/read", undefined, signal),
  );
  const groups = Object.entries(rateLimitsByLimitId ?? {})
    .map(([id, limit]) => group(limit, id))
    .filter((item) => item.windows.length > 0);
  if (groups.length) return groups;
  const legacy = group(rateLimits);
  return legacy.windows.length ? [legacy] : [];
}
