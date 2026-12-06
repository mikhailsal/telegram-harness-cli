import type { AdapterEvent, HarnessSettings } from "../adapters/contract.js";
import { fill } from "../channels/index.js";
import { harnessDefinition } from "../harnesses/registry.js";
import type { Language } from "../channels/index.js";
import type { RuntimeContext } from "./context.js";
import type { Turn } from "../store/index.js";
import {
  desiredModelRevision,
  desiredSettings,
  modelSelectionMatches,
} from "./settings-audit.js";
import { defaultModel, effortLabel } from "./harness-settings-model.js";
import type { SettingsState } from "./harness-settings-model.js";
import {
  holdCursor,
  later,
  readState,
  releaseHold,
} from "./harness-settings-runner.js";
import type { Outcome, Serialize } from "./harness-settings-runner.js";
import { recoverKey, recoverValue } from "./harness-settings-cards.js";

interface ModelSelection {
  model: string | undefined;
  revision: string;
}

interface NoticeTarget extends ModelSelection {
  chatId: string;
  language: Language;
}

// Codex rejected the model of a turn: hold the queue while that model is
// still desired and offer one tap back to Codex's default. Settings change
// only when the owner taps.
export function noticeModelUnavailable(
  ctx: RuntimeContext,
  serialize: Serialize | undefined,
  event: AdapterEvent,
): void {
  if (event.errorCode !== "modelNotFound" || !event.turnId) return;
  const key = `settings-notice/${event.turnId}`;
  if (ctx.store.getCursor(key)) return;
  ctx.store.setCursor(key, "1");
  const turn = telegramTurn(ctx, event.turnId);
  // A TUI turn failed: the owner sees it there, and Telegram's own override
  // may well be valid, so Telegram's queue is not held.
  if (!turn) {
    ctx.log("settings.model-unavailable", { model: "unknown", source: "tui" });
    return;
  }
  const selection = rejectedSelection(ctx, turn.id);
  ctx.log("settings.model-unavailable", {
    model: selection.model ?? "unknown",
  });
  const chatId = ctx.store.getCursor("chat-id");
  // Without a chat to explain it in, holding the queue would stall it silently.
  if (!chatId) return;
  if (selection.model && modelSelectionMatches(ctx, selection))
    ctx.store.setCursor(holdCursor, selection.model);
  const language = ctx.store.getCursor("language") === "ru" ? "ru" : "en";
  const target: NoticeTarget = {
    chatId,
    language,
    ...selection,
  };
  later(
    ctx,
    serialize,
    (signal) => readState(ctx, signal),
    (outcome) => sendNotice(ctx, target, outcome),
  );
}

// The Telegram turn Codex reported on, if Telegram submitted it.
function telegramTurn(
  ctx: RuntimeContext,
  externalTurnId: string,
): Turn | undefined {
  return ctx.store
    .listTurns(["submitting", "active", "uncertain", "completed", "failed"])
    .find(
      (turn) =>
        turn.entityId === ctx.entityId &&
        turn.source === "telegram" &&
        turn.externalTurnId === externalTurnId,
    );
}

// Older records lack a revision. A recorded "none" means the thread's own
// model was rejected, even if there is now a Telegram override.
function rejectedSelection(
  ctx: RuntimeContext,
  turnId: string,
): ModelSelection {
  const key = `turn-execution/${turnId}/submit`;
  const record =
    ctx.store.getCursor(`${key}/latest-model`) ?? ctx.store.getCursor(key);
  if (record === undefined)
    return {
      model: desiredSettings(ctx)?.model,
      revision: desiredModelRevision(ctx),
    };
  try {
    const { model, modelRevision } = JSON.parse(record) as {
      model?: unknown;
      modelRevision?: unknown;
    };
    return {
      model: typeof model === "string" && model !== "none" ? model : undefined,
      revision: typeof modelRevision === "string" ? modelRevision : "",
    };
  } catch {
    return { model: undefined, revision: "" };
  }
}

async function sendNotice(
  ctx: RuntimeContext,
  target: NoticeTarget,
  outcome: Outcome<SettingsState>,
): Promise<void> {
  const state = outcome.ok ? outcome.value : undefined;
  const fallback = state ? defaultModel(state) : undefined;
  const superseded = !modelSelectionMatches(ctx, target);
  const usable =
    !superseded && fallback && fallback.id !== target.model
      ? fallback
      : undefined;
  const text = noticeText(ctx, target, state, superseded, usable?.id);
  const message = await ctx.channel.bot.api
    .sendMessage(target.chatId, text, {
      ...(usable
        ? {
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text: fill(target.language, "recoverButton", {
                      default: usable.id,
                    }),
                    callback_data: "recover",
                  },
                ],
              ],
            },
          }
        : {}),
    })
    .catch((error: unknown) => {
      // No notice reached the owner, so nothing would ever lift the hold.
      if (!superseded && target.model) releaseHold(ctx);
      throw error;
    });
  if (usable)
    ctx.store.setCursor(
      recoverKey(target.chatId, message.message_id),
      recoverValue(target.model, target.revision),
    );
}

function noticeText(
  ctx: RuntimeContext,
  target: NoticeTarget,
  state: SettingsState | undefined,
  superseded: boolean,
  fallback: string | undefined,
): string {
  const key = superseded
    ? "modelUnavailableSuperseded"
    : fallback
      ? "modelUnavailable"
      : "modelUnavailableManual";
  return fill(target.language, key, {
    agent: harnessDefinition(ctx.config).displayName,
    model: target.model ?? state?.running?.model ?? "?",
    default: fallback,
  });
}

const tier = (language: Language, value: string | null | undefined) =>
  value === undefined
    ? undefined
    : value === null
      ? fill(language, "tierStandard")
      : fill(language, "tierFast", { tier: value });
const described = (language: Language, settings: HarnessSettings) =>
  [
    settings.model,
    settings.effort && `effort ${settings.effort}`,
    tier(language, settings.serviceTier),
  ]
    .filter(Boolean)
    .join(" · ") || effortLabel(language, undefined);

// The model lines of /status: what runs now, what Telegram sets for the next
// turns, and why they differ.
export function settingsStatusLines(
  ctx: RuntimeContext,
  language: Language,
  running: HarnessSettings | undefined,
): string[] {
  const lines = [
    running?.model
      ? fill(language, "statusRunning", {
          model: running.model,
          effort: effortLabel(language, running.effort),
        })
      : fill(language, "statusRunningUnknown"),
  ];
  const desired = desiredSettings(ctx);
  if (!desired) return [...lines, fill(language, "statusNoOverride")];
  lines.push(
    fill(language, "statusNext", { settings: described(language, desired) }),
  );
  const differs =
    running?.model !== undefined &&
    ((desired.model !== undefined && desired.model !== running.model) ||
      (desired.effort !== undefined && desired.effort !== running.effort));
  if (!differs) return lines;
  const sent = ctx.store.getCursor(sentCursor);
  lines.push(
    fill(
      language,
      sent === JSON.stringify(desired) ? "statusDiffers" : "statusPending",
    ),
  );
  return lines;
}
export const sentCursor = "harness-settings/sent";
