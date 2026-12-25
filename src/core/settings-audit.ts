import { z } from "zod";
import type { ChannelEvent } from "../channels/index.js";
import type { Turn } from "../store/index.js";
import { harnessDefinition } from "../harnesses/registry.js";
import type { RuntimeContext } from "./context.js";
import { chatMessageFormat, messageFormat, turnChatId } from "./format.js";

type Event = Pick<ChannelEvent, "updateId" | "chatId" | "userId" | "sentAt">;
export function desiredCursor(ctx: RuntimeContext): string {
  // Keep the Codex key so configuration saved by older versions still applies.
  return ctx.config.harness === "codex"
    ? "harness-settings/desired"
    : `harness-settings/desired/${ctx.config.harness}`;
}
const modelRevisionCursor = (ctx: RuntimeContext) =>
  `${desiredCursor(ctx)}/model-revision`;

export function desiredModelRevision(ctx: RuntimeContext): string {
  return ctx.store.getCursor(modelRevisionCursor(ctx)) ?? "";
}

export function modelSelectionMatches(
  ctx: RuntimeContext,
  selection: { model: string | undefined; revision: string },
): boolean {
  return (
    desiredModelRevision(ctx) === selection.revision &&
    desiredSettings(ctx)?.model === selection.model
  );
}

const desiredSchema = z
  .object({
    model: z.string().min(1).optional(),
    effort: z.string().min(1).optional(),
    serviceTier: z.string().min(1).nullable().optional(),
  })
  .strict();
export interface DesiredSettings {
  model?: string;
  effort?: string;
  // A tier id from /fast on; null after /fast off.
  serviceTier?: string | null;
}
function clean(value: z.infer<typeof desiredSchema>): DesiredSettings {
  return {
    ...(value.model ? { model: value.model } : {}),
    ...(value.effort ? { effort: value.effort } : {}),
    ...(value.serviceTier === undefined
      ? {}
      : { serviceTier: value.serviceTier }),
  };
}
interface Values {
  mode: "queue" | "steer";
  format: "rich" | "regular";
  harness: DesiredSettings;
}
type Setting = keyof Values;
function oneOf(value: unknown, allowed: readonly string[]): string {
  if (typeof value !== "string" || !allowed.includes(value))
    throw new Error("Invalid setting value");
  return value;
}
// One validator and one cursor per setting; the stored value is a string.
const settings: Record<
  Setting,
  {
    cursor: (chatId: string, ctx: RuntimeContext) => string;
    encode: (value: unknown) => string;
  }
> = {
  mode: {
    cursor: () => "followup-mode",
    encode: (value) => oneOf(value, ["queue", "steer"]),
  },
  format: {
    cursor: (chatId) => `message-format/${chatId}`,
    encode: (value) => oneOf(value, ["rich", "regular"]),
  },
  harness: {
    cursor: (_chatId, ctx) => desiredCursor(ctx),
    encode: (value) => {
      const parsed = desiredSchema.safeParse(value);
      if (!parsed.success) throw new Error("Invalid setting value");
      return JSON.stringify(clean(parsed.data));
    },
  },
};

export function applySetting<K extends Setting>(
  ctx: RuntimeContext,
  event: Event,
  setting: K,
  value: Values[K],
): boolean {
  const entry = settings[setting];
  const stored = entry.encode(value);
  // Keep the model revision in the same transaction as the setting it tracks.
  const modelChanged =
    setting === "harness" &&
    parseDesiredSettings(stored)?.model !== desiredSettings(ctx)?.model;
  const audit = {
    updateId: event.updateId,
    chatId: event.chatId,
    userId: event.userId,
    sentAt: event.sentAt,
    appliedAt: ctx.now().toISOString(),
    setting,
    value,
  };
  const applied = ctx.store.applySetting(
    event.updateId,
    entry.cursor(event.chatId, ctx),
    stored,
    JSON.stringify(audit),
    modelChanged ? modelRevisionCursor(ctx) : undefined,
  );
  if (applied) ctx.log("setting.applied", audit);
  return applied;
}

export function parseDesiredSettings(raw: string): DesiredSettings | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = undefined;
  }
  const parsed = desiredSchema.safeParse(value);
  return parsed.success ? clean(parsed.data) : undefined;
}

// Absent, empty and invalid settings all mean "no Telegram override".
export function desiredSettings(
  ctx: RuntimeContext,
): DesiredSettings | undefined {
  const raw = ctx.store.getCursor(desiredCursor(ctx));
  if (!raw) return undefined;
  const settings = parseDesiredSettings(raw);
  if (!settings) ctx.log("settings.desired-invalid");
  return settings && Object.keys(settings).length ? settings : undefined;
}

export function effectiveSettings(
  ctx: RuntimeContext,
  chatId: string,
): {
  mode: "queue" | "steer";
  format: "rich" | "regular";
} {
  const mode = ctx.store.getCursor("followup-mode");
  return {
    mode: harnessDefinition(ctx.config).telegram.queueOnly
      ? "queue"
      : mode === "queue" || mode === "steer"
        ? mode
        : ctx.config.mode,
    format: chatMessageFormat(ctx, chatId),
  };
}

function executionAdapter({ config }: RuntimeContext): string {
  if (config.harness === "codex") return config.codex.adapter;
  return config.harness === "agy" ? config.agy.adapter : config.harness;
}
export function recordExecution(
  ctx: RuntimeContext,
  turn: Turn,
  action: "submit" | "steer",
  sent?: DesiredSettings,
): void {
  const chatId = turnChatId(ctx, turn);
  const key = `turn-execution/${turn.id}/${action}`;
  const model = sent?.model ?? "none";
  const submission =
    action === "submit"
      ? { model, modelRevision: desiredModelRevision(ctx) }
      : undefined;
  if (ctx.store.getCursor(key)) {
    // Auth retry can submit the same turn again. Preserve the original audit.
    if (submission)
      ctx.store.setCursor(`${key}/latest-model`, JSON.stringify(submission));
    return;
  }
  const details = {
    turnId: turn.id,
    sessionId: ctx.sessionId,
    chatId,
    action,
    mode: effectiveSettings(ctx, chatId).mode,
    format: messageFormat(ctx, turn, chatId),
    adapter: executionAdapter(ctx),
    model,
    ...(submission ? { modelRevision: submission.modelRevision } : {}),
    effort: sent?.effort ?? "none",
    serviceTier:
      sent?.serviceTier === undefined
        ? "none"
        : (sent.serviceTier ?? "standard"),
    at: ctx.now().toISOString(),
  };
  ctx.store.setCursor(key, JSON.stringify(details));
  ctx.log("turn.execution", details);
}
