import { catalog, fill } from "../channels/index.js";
import type { ChannelEvent } from "../channels/index.js";
import { acknowledge } from "./callback.js";
import type { RuntimeContext } from "./context.js";
import {
  chooseModel,
  defaultChoice,
  defaultModel,
  effortCard,
  effortLabel,
  findVisible,
  modelCard,
  supports,
} from "./harness-settings-model.js";
import type { CardSnapshot, SettingsState } from "./harness-settings-model.js";
import {
  desiredVersion,
  failureText,
  later,
  precondition,
  readState,
  settingsHeld,
} from "./harness-settings-runner.js";
import type { Outcome, Serialize } from "./harness-settings-runner.js";
import {
  modelSelectionMatches,
  parseDesiredSettings,
} from "./settings-audit.js";
import { editCard, readSnapshot, sendText } from "./harness-settings-io.js";
import {
  afterChange,
  commit,
  effortConfirmation,
  modelConfirmation,
  resetLine,
  tierLine,
} from "./harness-settings-reply.js";

type Decision = Extract<ChannelEvent, { kind: "decision" }>;
interface Pick {
  snapshot: CardSnapshot;
  id: string;
  version: string;
}

function liveCard(ctx: RuntimeContext, event: Decision): boolean {
  return ctx.store
    .listTransients()
    .some(
      (row) =>
        row.kind === "command" &&
        row.chatId === event.chatId &&
        row.messageId === event.messageId,
    );
}

// A tap on a model or effort card. The callback is answered at once; the
// card is edited after the reads finish.
export async function decideSettingsCard(
  ctx: RuntimeContext,
  serialize: Serialize | undefined,
  event: Decision,
): Promise<boolean> {
  const match = /^(model|effort):(\d+)$/u.exec(event.data);
  if (!match?.[1] || !match[2]) return false;
  const snapshot = liveCard(ctx, event)
    ? readSnapshot(ctx, event.chatId, event.messageId)
    : undefined;
  const id = snapshot?.ids[Number(match[2])];
  if (snapshot?.kind !== match[1] || id === undefined) {
    await acknowledge(ctx, event.callbackId, catalog[event.language].stale);
    return true;
  }
  const blocked = precondition(ctx, event.language);
  await acknowledge(ctx, event.callbackId, blocked);
  if (blocked) return true;
  const pick = { snapshot, id, version: desiredVersion(ctx) };
  const need = snapshot.kind === "effort" ? "efforts" : "choice";
  later(
    ctx,
    serialize,
    (signal) => readState(ctx, signal, need),
    (outcome) => applyPick(ctx, event, pick, outcome),
  );
  return true;
}

async function applyPick(
  ctx: RuntimeContext,
  event: Decision,
  pick: Pick,
  outcome: Outcome<SettingsState>,
): Promise<void> {
  if (!outcome.ok) {
    await sendText(ctx, event, failureText(ctx, event.language, outcome.error));
    return;
  }
  const state = outcome.value;
  if (desiredVersion(ctx) !== pick.version) {
    await refresh(ctx, event, state, pick, "settingsChanged");
    return;
  }
  if (pick.snapshot.kind === "model") await pickModel(ctx, event, state, pick);
  else await pickEffort(ctx, event, state, pick);
}

// Re-renders the tapped card with a note on top; nothing is written.
async function refresh(
  ctx: RuntimeContext,
  event: Decision,
  state: SettingsState,
  pick: Pick,
  note: "settingsChanged" | "settingsGone",
): Promise<void> {
  const header = fill(event.language, note, { id: pick.id });
  const current =
    state.desired?.model ?? state.running?.model ?? pick.snapshot.model;
  const model =
    pick.snapshot.kind === "effort"
      ? state.models.find((item) => item.id === current)
      : undefined;
  const card = model
    ? effortCard(event.language, state, model)
    : modelCard(event.language, state);
  await editCard(ctx, event, `${header}\n\n${card.text}`, card);
}

async function pickModel(
  ctx: RuntimeContext,
  event: Decision,
  state: SettingsState,
  pick: Pick,
): Promise<void> {
  const model = findVisible(state, pick.id);
  if (!model) {
    await refresh(ctx, event, state, pick, "settingsGone");
    return;
  }
  const choice = chooseModel(state, model);
  commit(ctx, event, choice.settings);
  if (!model.supportedReasoningEfforts.length) {
    await editCard(ctx, event, modelConfirmation(ctx, event, state, choice));
    return;
  }
  const saved: SettingsState = { ...state, desired: choice.settings };
  const effort = choice.settings.effort ?? state.running?.effort;
  const header = [
    fill(event.language, "modelSaved", {
      model: model.id,
      effort: effortLabel(event.language, effort),
    }),
    resetLine(event.language, choice),
    tierLine(ctx, event.language, state, model.id),
    ...afterChange(ctx, event, state),
  ]
    .filter(Boolean)
    .join("\n");
  const card = effortCard(event.language, saved, model, header);
  await editCard(ctx, event, card.text, card);
}

async function pickEffort(
  ctx: RuntimeContext,
  event: Decision,
  state: SettingsState,
  pick: Pick,
): Promise<void> {
  const model = state.models.find((item) => item.id === pick.snapshot.model);
  const current = state.desired?.model ?? state.running?.model;
  if (current !== undefined && current !== pick.snapshot.model) {
    // The card offers another model's efforts; /model ran since it was shown.
    await refresh(ctx, event, state, pick, "settingsChanged");
    return;
  }
  if (!model || !supports(model, pick.id)) {
    await refresh(ctx, event, state, pick, "settingsGone");
    return;
  }
  commit(ctx, event, { ...state.desired, effort: pick.id });
  await editCard(
    ctx,
    event,
    effortConfirmation(ctx, event, state, model.id, pick.id),
  );
}

// The one-tap repair offered by the modelUnavailable notice.
export async function decideRecover(
  ctx: RuntimeContext,
  serialize: Serialize | undefined,
  event: Decision,
): Promise<boolean> {
  if (event.data !== "recover") return false;
  const key = recoverKey(event.chatId, event.messageId);
  const saved = ctx.store.getCursor(key);
  const target = recoveryTarget(saved);
  const canRecover = () =>
    target !== undefined &&
    ctx.store.getCursor(key) === saved &&
    modelSelectionMatches(ctx, target);
  if (!canRecover()) {
    await acknowledge(ctx, event.callbackId, catalog[event.language].stale);
    return true;
  }
  const blocked = precondition(ctx, event.language);
  await acknowledge(ctx, event.callbackId, blocked);
  if (blocked) return true;
  later(
    ctx,
    serialize,
    (signal) => readState(ctx, signal),
    async (outcome) => {
      if (!canRecover()) {
        await sendText(ctx, event, catalog[event.language].stale);
        return;
      }
      await applyRecovery(ctx, event, key, outcome);
    },
  );
  return true;
}

async function applyRecovery(
  ctx: RuntimeContext,
  event: Decision,
  key: string,
  outcome: Outcome<SettingsState>,
): Promise<void> {
  const model = outcome.ok ? defaultModel(outcome.value) : undefined;
  if (!outcome.ok || !model) {
    const text = outcome.ok
      ? fill(event.language, "noModels", { agent: outcome.value.agent })
      : failureText(ctx, event.language, outcome.error);
    await sendText(ctx, event, text);
    return;
  }
  const state = outcome.value;
  if (model.id === state.desired?.model && settingsHeld(ctx)) {
    await sendText(
      ctx,
      event,
      fill(event.language, "modelUnavailableManual", {
        agent: state.agent,
        model: model.id,
      }),
    );
    return;
  }
  const choice = defaultChoice(model);
  commit(ctx, event, choice.settings);
  ctx.store.setCursor(key, "");
  await editCard(ctx, event, modelConfirmation(ctx, event, state, choice));
}

export const recoverKey = (chatId: string, messageId: number) =>
  `settings-recover/${chatId}/${String(messageId)}`;

export const recoverValue = (model: string | undefined, revision: string) =>
  JSON.stringify({ version: model ? JSON.stringify({ model }) : "", revision });

// Older notices have a full settings snapshot and no model revision.
function recoveryTarget(raw: string | undefined) {
  if (!raw) return undefined;
  try {
    const { version, revision = "" } = JSON.parse(raw) as {
      version?: unknown;
      revision?: unknown;
    };
    if (typeof version !== "string" || typeof revision !== "string")
      return undefined;
    const settings = parseDesiredSettings(version || "{}");
    return settings ? { model: settings.model, revision } : undefined;
  } catch {
    return undefined;
  }
}
