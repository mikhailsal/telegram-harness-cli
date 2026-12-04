import type {
  HarnessAdapter,
  UsageGroup,
  UsageWindow,
} from "../adapters/contract.js";
import { catalog, type Language } from "../channels/index.js";
import { harnessDefinition } from "../harnesses/registry.js";
import type { RuntimeContext } from "./context.js";
import { later, type Serialize } from "./harness-settings-runner.js";

const pendingUsage = new WeakMap<HarnessAdapter, Promise<UsageGroup[]>>();

function sharedUsage(
  adapter: HarnessAdapter,
  read: (signal: AbortSignal) => Promise<UsageGroup[]>,
  signal: AbortSignal,
): Promise<UsageGroup[]> {
  const current = pendingUsage.get(adapter);
  if (current) return current;
  const request = read(signal).finally(() => pendingUsage.delete(adapter));
  pendingUsage.set(adapter, request);
  return request;
}

export async function runUsageCommand(
  ctx: RuntimeContext,
  serialize: Serialize | undefined,
  language: Language,
  reply: (text: string) => Promise<void>,
): Promise<void> {
  const strings = catalog[language];
  const adapter = ctx.adapter;
  if (!ctx.adapterReady) {
    await reply(strings.usageNotReady);
    return;
  }
  const read = adapter.readUsage?.bind(adapter);
  if (!read) {
    await reply(strings.usageUnsupported);
    return;
  }
  later(
    ctx,
    serialize,
    (signal) => sharedUsage(adapter, read, signal),
    async (outcome) => {
      if (ctx.signal.aborted) return;
      if (!outcome.ok) {
        ctx.log("usage.read-failed");
        await reply(strings.usageFailed);
        return;
      }
      const agent = harnessDefinition(ctx.config).displayName;
      const groups = outcome.value;
      await reply(
        groups.length
          ? usageText(groups, agent, language, ctx.config.timezone)
          : strings.usageEmpty,
      );
    },
  );
}

function formatDuration(minutes: number, locale: string): string {
  const units = [
    [1440, "day"],
    [60, "hour"],
  ] as const;
  const [scale, unit] = units.find(([scale]) => minutes % scale === 0) ?? [
    1,
    "minute",
  ];
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit,
    unitDisplay: "short",
  }).format(minutes / scale);
}

function usageText(
  groups: UsageGroup[],
  agent: string,
  language: Language,
  timeZone: string,
): string {
  const strings = catalog[language];
  const locale = language === "ru" ? "ru-RU" : "en-GB";
  const percent = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 2,
  });
  const reset = new Intl.DateTimeFormat(locale, {
    timeZone,
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });
  const line = (window: UsageWindow): string => {
    const label = window.durationMinutes
      ? formatDuration(window.durationMinutes, locale)
      : (window.label ?? strings.usageLimit);
    const used = `${percent.format(window.usedPercent / 100)} ${strings.usageUsed}`;
    return window.resetsAt === undefined
      ? `• ${label} · ${used}`
      : `• ${label} · ${used} · ${strings.usageReset} ${reset.format(window.resetsAt)}`;
  };
  const sections = groups.map(({ label, windows }) => {
    const heading =
      label?.toLowerCase() === agent.toLowerCase() ? undefined : label;
    return [heading, ...windows.map(line)].filter(Boolean).join("\n");
  });
  return [`${agent} · ${strings.usage}`, ...sections].join("\n\n");
}
