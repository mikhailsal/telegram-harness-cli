import type { Language } from "./types.js";

// Replies of /model, /effort and /fast. `{name}` marks a value filled by `fill`.
export const settingsCatalog = {
  en: {
    modelCard: "{agent} model: {model} · effort {effort}. Pick a model:",
    effortCard: "Reasoning effort for {model}. Pick a level:",
    modelSaved:
      "Model saved: {model} · effort {effort}. Applies to the next turn, queued messages included. Pick an effort:",
    modelHint:
      "Type: /model <id> · /model default (pin {agent}'s default) · /model reset (stop overriding)",
    effortHint: "Type: /effort <level>",
    otherModels: "Other models: /model <id>",
    defaultLabel: "(default)",
    modelApplied:
      "✓ Model {model} · effort {effort}. Applies from the next turn, including queued messages.",
    effortApplied:
      "✓ Effort {effort} for {model}. Applies from the next turn, including queued messages.",
    effortReset:
      "{model} does not support effort {old}, so the effort is reset to {effort}.",
    keepsCurrentTurn: "The current turn keeps {old}.",
    steerJoins:
      "Steer is on: messages sent during the running turn join it and keep its settings.",
    defaultPinned:
      "Pinned {agent}'s default model {model}. A later change of {agent}'s default is not followed until you run /model default again.",
    modelReset:
      "✓ Telegram override removed. The thread keeps {current} until it is changed in the TUI or /new starts from {agent}'s config.",
    currentSetting: "the thread's current setting",
    effortDefault: "default",
    settingsGone:
      "{id} is no longer offered. Nothing changed; the card is refreshed.",
    settingsChanged:
      "The setting changed meanwhile. Nothing changed by this tap; the card is refreshed.",
    settingsChangedTyped:
      "The setting changed while this command waited. Nothing changed by it; send it again if you still want it.",
    noModels:
      "⚠️ {agent} reported no selectable models. Nothing changed. Details: thc doctor",
    noEfforts:
      "{model} has no reasoning effort levels to choose. Nothing changed.",
    settingsUnavailable:
      "⚠️ Could not read the {agent} model list ({reason}). Nothing changed. Try again; if it repeats: thc doctor",
    settingsUnsupported:
      "⚠️ This Codex cannot list models; /model needs codex-cli 0.169.0 or newer. Nothing changed. Check the installed version: thc doctor",
    settingsNeedProtocol:
      'Model switching needs the protocol adapter; this bridge uses tmux. Nothing changed. See docs/cli.md, "Choosing tmux".',
    settingsNotReady:
      "{agent} is not connected yet. Nothing changed. Try again in a moment; /status shows the connection.",
    unknownModel: '"{input}" is not a model here. Choose one of: ',
    unknownEffort: '"{input}" is not supported by {model}. Choose one of: ',
    modelUnavailable:
      "⚠️ {model} is not available in this {agent}. Your last message was not processed. Queued messages wait until you switch. Switch to {default}, then send it again.",
    modelUnavailableManual:
      "⚠️ {model} is not available in this {agent}. Your last message was not processed. Queued messages wait until you switch. Pick another model with /model, then send it again.",
    modelUnavailableSuperseded:
      "⚠️ {model} was unavailable in this {agent}. Your last message was not processed. Send it again with your current model.",
    recoverButton: "Switch to {default}",
    statusRunning: "Running: {model} · effort {effort}",
    statusRunningUnknown: "Running: unknown",
    statusNext: "Next turns: {settings} (Telegram override)",
    statusNoOverride: "Next turns: no Telegram override",
    statusPending: "pending: applies from the next turn",
    statusDiffers:
      "differs from the running thread (changed in the TUI?); the next Telegram turn applies the override",
    fastApplied:
      "✓ Fast mode on for {model} ({tier}). Applies from the next turn, including queued messages.",
    fastOff:
      "✓ Fast mode off: the standard tier applies from the next turn, including queued messages.",
    noFastTier: "{model} offers no fast tier. Nothing changed.",
    fastUsage:
      '"{input}" is not a /fast option. Use /fast, /fast on or /fast off. Nothing changed.',
    fastKept: "Fast mode stays on; /fast off turns it off.",
    fastUnlisted:
      "{model} does not list the {tier} tier, but fast mode stays on and each turn still asks for it; /fast off turns it off.",
    tierFast: "fast mode ({tier})",
    tierStandard: "fast mode off",
  },
  ru: {
    modelCard: "Модель {agent}: {model} · глубина {effort}. Выбери модель:",
    effortCard: "Глубина рассуждений для {model}. Выбери уровень:",
    modelSaved:
      "Модель сохранена: {model} · глубина {effort}. Действует со следующей задачи, включая сообщения в очереди. Выбери глубину:",
    modelHint:
      "Текстом: /model <id> · /model default (закрепить модель {agent} по умолчанию) · /model reset (больше не переопределять)",
    effortHint: "Текстом: /effort <уровень>",
    otherModels: "Другие модели: /model <id>",
    defaultLabel: "(по умолчанию)",
    modelApplied:
      "✓ Модель {model} · глубина {effort}. Действует со следующей задачи, включая сообщения в очереди.",
    effortApplied:
      "✓ Глубина {effort} для {model}. Действует со следующей задачи, включая сообщения в очереди.",
    effortReset:
      "{model} не поддерживает глубину {old}, поэтому глубина сброшена на {effort}.",
    keepsCurrentTurn: "Текущая задача продолжает с {old}.",
    steerJoins:
      "Включён Steer: сообщения во время задачи присоединяются к ней и сохраняют её настройки.",
    defaultPinned:
      "Закреплена модель {agent} по умолчанию {model}. Если {agent} сменит модель по умолчанию, мост не последует за ней, пока снова не выполнишь /model default.",
    modelReset:
      "✓ Переопределение из Telegram снято. Разговор сохраняет {current}, пока её не сменят в TUI или /new не начнёт разговор по конфигурации {agent}.",
    currentSetting: "текущую настройку разговора",
    effortDefault: "по умолчанию",
    settingsGone:
      "{id} больше не предлагается. Ничего не изменилось; карточка обновлена.",
    settingsChanged:
      "Настройка успела измениться. Это нажатие ничего не изменило; карточка обновлена.",
    settingsChangedTyped:
      "Настройка изменилась, пока команда ждала. Эта команда ничего не изменила; отправь её снова, если она ещё нужна.",
    noModels:
      "⚠️ {agent} не сообщил ни одной доступной модели. Ничего не изменилось. Подробности: thc doctor",
    noEfforts:
      "У {model} нет уровней глубины рассуждений. Ничего не изменилось.",
    settingsUnavailable:
      "⚠️ Не удалось прочитать список моделей {agent} ({reason}). Ничего не изменилось. Попробуй ещё раз; если повторится: thc doctor",
    settingsUnsupported:
      "⚠️ Этот Codex не умеет перечислять модели; для /model нужен codex-cli 0.169.0 или новее. Ничего не изменилось. Проверь установленную версию: thc doctor",
    settingsNeedProtocol:
      'Смена модели работает только с протокольным адаптером, а этот мост использует tmux. Ничего не изменилось. См. docs/cli.md, раздел "Choosing tmux".',
    settingsNotReady:
      "{agent} ещё не подключён. Ничего не изменилось. Попробуй чуть позже; подключение видно в /status.",
    unknownModel: '"{input}" — здесь нет такой модели. Выбери одну из: ',
    unknownEffort:
      '"{input}" не поддерживается моделью {model}. Выбери один из: ',
    modelUnavailable:
      "⚠️ Модель {model} недоступна в этом {agent}. Последнее сообщение не обработано. Сообщения в очереди ждут, пока не сменишь модель. Переключись на {default} и отправь его снова.",
    modelUnavailableManual:
      "⚠️ Модель {model} недоступна в этом {agent}. Последнее сообщение не обработано. Сообщения в очереди ждут, пока не сменишь модель. Выбери другую модель через /model и отправь его снова.",
    modelUnavailableSuperseded:
      "⚠️ Модель {model} была недоступна в этом {agent}. Последнее сообщение не обработано. Отправь его снова с текущей моделью.",
    recoverButton: "Переключиться на {default}",
    statusRunning: "Сейчас: {model} · глубина {effort}",
    statusRunningUnknown: "Сейчас: неизвестно",
    statusNext: "Следующие задачи: {settings} (переопределено из Telegram)",
    statusNoOverride: "Следующие задачи: без переопределения из Telegram",
    statusPending: "ожидает: действует со следующей задачи",
    statusDiffers:
      "отличается от текущего разговора (изменено в TUI?); следующая задача из Telegram применит переопределение",
    fastApplied:
      "✓ Быстрый режим для {model} включён ({tier}). Действует со следующей задачи, включая сообщения в очереди.",
    fastOff:
      "✓ Быстрый режим выключен: со следующей задачи, включая сообщения в очереди, действует обычная скорость.",
    noFastTier: "У {model} нет быстрого режима. Ничего не изменилось.",
    fastUsage:
      '"{input}" — такого варианта у /fast нет. Используй /fast, /fast on или /fast off. Ничего не изменилось.',
    fastKept: "Быстрый режим остаётся включённым; выключить: /fast off.",
    fastUnlisted:
      "У {model} нет режима {tier}, но быстрый режим остаётся включённым и каждая задача его запрашивает; выключить: /fast off.",
    tierFast: "быстрый режим ({tier})",
    tierStandard: "быстрый режим выключен",
  },
} satisfies Record<Language, Record<string, string>>;
type Assert<T extends true> = T;
export type SettingsCatalogParity = Assert<
  keyof typeof settingsCatalog.en extends keyof typeof settingsCatalog.ru
    ? keyof typeof settingsCatalog.ru extends keyof typeof settingsCatalog.en
      ? true
      : false
    : false
>;
export type SettingsText = keyof typeof settingsCatalog.en;

export function fill(
  language: Language,
  key: SettingsText,
  values: Record<string, string | undefined> = {},
): string {
  return settingsCatalog[language][key].replace(
    /\{(\w+)\}/gu,
    (match, name: string) =>
      values[name] ?? (name === "agent" ? "Codex" : match),
  );
}
