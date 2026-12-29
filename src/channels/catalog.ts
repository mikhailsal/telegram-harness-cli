import type { Language } from "./types.js";
export const catalog = {
  en: {
    configBroken: "Invalid configuration",
    pollConflict: "Another bot instance is receiving updates",
    loginNeeded: "Codex login is required",
    requestApplied: "You allowed",
    requestDenied: "You denied",
    requestExpired: "Expired, declined",
    statusFolder: "Folder",
    statusHarness: "Harness",
    statusMode: "Follow-ups",
    attachWaiting: "Waiting for the terminal session",
    attachHelp: "Attach to the Codex terminal session",
    empty: "✓ Done, no text response",
    yes: "Yes",
    no: "No",
    stale: "Already resolved",
    working: "⏳ Working",
    thinking: "💭 Thinking",
    waiting: "⏸ Waiting for your decision ↑",
    reconnecting: "🔌 {agent} unavailable, reconnecting",
    interrupted: "⚠️ {agent} interrupted the task",
    agyInterrupted: "⚠️ The Antigravity task was interrupted",
    agyTmuxStopUnsupported:
      "Antigravity tmux cannot interrupt a turn from Telegram.",
    interruptedRestart: "⚠️ Task interrupted when the bridge restarted",
    failed: "⚠️ Task failed. Details: thc doctor",
    failedWith: "⚠️ Task failed. {agent} error:",
    down: "⚠️ Bridge is not working",
    stop: "Stop",
    status: "Status",
    usage: "Subscription usage",
    usageUnsupported: "Subscription usage is unavailable for this adapter.",
    usageNotReady: "The harness is connecting. Try /usage again in a moment.",
    usageEmpty:
      "The provider returned no subscription quotas for this account.",
    usageFailed: "⚠️ Could not read subscription usage. Try again in a moment.",
    usageLimit: "Quota",
    usageUsed: "used",
    usageReset: "resets",
    new: "New conversation",
    mode: "Mode",
    compact: "Compact context",
    format: "Message format",
    model: "{agent} model",
    effort: "Reasoning effort",
    fast: "Fast mode",
    formatRich: "Rich",
    formatRegular: "Regular",
    formatRichInfo:
      "Rich: formatted blocks and tables. Telegram does not forward partial text quotes. Changes apply to the next turn.",
    formatRegularInfo:
      "Regular: basic formatting and partial text quotes; tables are text and long replies split at 4096 characters. Changes apply to the next turn.",
    compacting: "⏳ Compacting context",
    compactCompleted: "Context compacted.",
    compactFailed: "⚠️ Context compaction failed. Details: thc doctor",
    compactFailedWith: "⚠️ Context compaction failed. {agent} error:",
    compactRejected:
      "⚠️ Could not start context compaction. Details: thc doctor",
    agyCompactUnsupported: "Antigravity ACP does not support /compact.",
    agyFastUnsupported: "Antigravity ACP does not support /fast.",
    agyNetwork: "Network: open (agy)",
    agyTmuxWelcome:
      "Connected to Antigravity tmux. Send a task or file. Messages wait in the queue. Use /status to check the bridge or /new to start a conversation.",
    agyTmuxQueueOnly: "Antigravity tmux queues follow-up messages.",
    agyWelcome:
      "Connected to Antigravity. Send a task or file. Use /mode for follow-ups and /model or /effort to change agent settings.",
    claudeWelcome:
      "Connected to Claude Code. Send a task or file. Messages wait in the queue. Use /status to check the bridge, /stop to interrupt, and /new to start a new conversation.",
    claudeQueueOnly: "Claude Code uses the queue for follow-ups.",
    claudeUnsupported:
      "This command is unavailable for Claude Code. See /help.",
    claudeAuth:
      "Claude Code needs a subscription sign-in. Run claude auth login as the bridge user and send a new message. If sign-in still fails, restart the bridge.",
    claudeSessionLost:
      "Claude Code could not find the saved conversation. Use /new to start a new conversation and keep the Telegram history.",
    claudeVersionMismatch:
      "Claude Code is too old for the bridge. Run claude update on the computer, then send the message again.",
    cleanupFailed:
      "The bridge could not verify that the previous {agent} worker stopped. Check its processes and the bridge log before retrying.",
    claudeFailed:
      "Claude Code could not complete the turn. Run thc doctor and thc tail --lines 50. Check the workspace before retrying.",
    freehandWelcome:
      "Connected to Freehand. Send a task or file. Messages wait in the queue. Use /status to check the bridge, /stop to interrupt, /new to start a new conversation, /compact to compact the context, and /model or /effort to change agent settings.",
    freehandQueueOnly: "Freehand uses the queue for follow-ups.",
    freehandUnsupported: "This command is unavailable for Freehand. See /help.",
    freehandAuth:
      "Freehand has no sign-in for this model. Run freehand login as the bridge user and send the message again.",
    freehandSessionLost:
      "Freehand could not find the saved conversation. Use /new to start a new conversation and keep the Telegram history.",
    freehandVersionMismatch:
      "The bridge does not support this Freehand version. Run thc doctor to find the required version.",
    freehandBusy:
      "This conversation is running in another Freehand process. Wait for it to finish or close it, then send the message again.",
    freehandFailed:
      "Freehand could not complete the turn. Run thc doctor and thc tail --lines 50. Check the workspace before retrying.",
    nothingToCompact:
      "Nothing to compact yet: the conversation is still short.",
    commandNotStopped:
      "⚠️ The task has stopped, but the bridge could not confirm that its shell command ended. Check the processes before you continue.",
    codexModeBusy:
      '⚠️ A Codex task that started in the other mode is not finished. Set codex.adapter back to "{mode}" in .thc/config.json, restart the bridge and let the task finish, or stop it.',
    agySessionLost:
      "Antigravity no longer has the saved conversation. A new one is ready.",
    compactUncertain:
      "⚠️ Compaction may have started. Check status before trying again.",
    help: "Help",
    welcome:
      "Connected to Codex. Send a task, photo, or file. Commands are in the menu. Use /mode queue|steer for follow-ups during a task: Queue waits, Steer sends immediately. Use /format to change format: Rich does not receive partial text quotes. Use /model and /effort to switch the Codex model and reasoning effort, and /fast for its fast mode.",
    downloadFailed: "File could not be downloaded",
    tooLarge: "Telegram cannot download files over 20 MiB",
    resolvedElsewhere: "Resolved in terminal",
    allowed: "You allowed",
    denied: "You denied",
    expired: "Expired, declined",
    deliveryAfterError: "(delivered after an error)",
    queue: "Waiting",
    acknowledged: "Follow-up received",
    submitting: "⏳ Sending to agent",
    terminalWorking: "🖥 Working on a terminal task",
    continuing: "Continuing the task",
    newDeferred: "A new conversation will start after this task",
    stalled: "No updates for",
    effortShort: "effort",
    fastShort: "fast",
    stalledHint: "/stop interrupts the task",
    running: "Running",
    reading: "Reading",
    editing: "Editing files",
    inputFailed:
      "⚠️ Could not send the message: {agent} is not accepting input. Details: thc doctor",
    idle: "Idle",
    newStarted: "New conversation started. History is preserved.",
    queueMode: "Follow-ups: Queue",
    steerMode: "Follow-ups: Steer (send immediately)",
    chooseQueue: "Queue",
    chooseSteer: "Steer (send immediately)",
    closed: "Not applied: the request is already closed",
    reactions: "Reactions are included in the conversation.",
    welcomePrompt: "Send something to check the connection.",
    moreLines: "more lines",
    file: "file",
    photo: "photo",
    voice: "voice message",
  },
  ru: {
    configBroken: "Ошибка конфигурации",
    pollConflict: "Другой экземпляр бота получает обновления",
    loginNeeded: "Нужно войти в Codex",
    requestApplied: "Ты разрешил",
    requestDenied: "Ты запретил",
    requestExpired: "Истекло, отклонено",
    statusFolder: "Папка",
    statusHarness: "Агент",
    statusMode: "Дополнения",
    attachWaiting: "Ожидаю терминальную сессию",
    attachHelp: "Подключиться к терминальной сессии Codex",
    empty: "✓ Готово, текстового ответа нет",
    yes: "Да",
    no: "Нет",
    stale: "Уже неактуально",
    working: "⏳ Работаю",
    thinking: "💭 Думаю",
    waiting: "⏸ Жду твоего решения ↑",
    reconnecting: "🔌 {agent} недоступен, переподключаюсь",
    interrupted: "⚠️ {agent} прервал задачу",
    agyInterrupted: "⚠️ Задача Antigravity прервана",
    agyTmuxStopUnsupported:
      "В режиме Antigravity tmux нельзя прервать ход из Telegram.",
    interruptedRestart: "⚠️ Задача прервалась при перезапуске моста",
    failed: "⚠️ Задача не завершилась. Подробности: thc doctor",
    failedWith: "⚠️ Задача не завершилась. Ошибка {agent}:",
    down: "⚠️ Мост не работает",
    stop: "Остановить",
    status: "Статус",
    usage: "Расход подписки",
    usageUnsupported: "Этот адаптер не показывает расход подписки.",
    usageNotReady: "Агент ещё подключается. Повтори /usage чуть позже.",
    usageEmpty: "Провайдер не вернул квоты подписки для этого аккаунта.",
    usageFailed: "⚠️ Не удалось получить расход подписки. Попробуй чуть позже.",
    usageLimit: "Квота",
    usageUsed: "использовано",
    usageReset: "сброс",
    new: "Новый разговор",
    mode: "Режим",
    compact: "Сжать контекст",
    format: "Формат сообщений",
    model: "Модель {agent}",
    effort: "Глубина рассуждений",
    fast: "Быстрый режим",
    formatRich: "Rich",
    formatRegular: "Обычный",
    formatRichInfo:
      "Rich: форматированные блоки и таблицы. Telegram не передаёт цитаты отдельных фрагментов текста. Изменение действует со следующей задачи.",
    formatRegularInfo:
      "Обычный: базовое форматирование и цитаты фрагментов; таблицы — текстом, длинные ответы делятся по 4096 символов. Изменение действует со следующей задачи.",
    compacting: "⏳ Сжимаю контекст",
    compactCompleted: "Контекст сжат.",
    compactFailed: "⚠️ Не удалось сжать контекст. Подробности: thc doctor",
    compactFailedWith: "⚠️ Не удалось сжать контекст. Ошибка {agent}:",
    compactRejected:
      "⚠️ Не удалось начать сжатие контекста. Подробности: thc doctor",
    agyCompactUnsupported: "Antigravity ACP не поддерживает /compact.",
    agyFastUnsupported: "Antigravity ACP не поддерживает /fast.",
    agyNetwork: "Сеть: открыта (agy)",
    agyTmuxWelcome:
      "Подключён к Antigravity tmux. Пришли задачу или файл. Сообщения ждут в очереди. /status показывает состояние моста, /new начинает новый разговор.",
    agyTmuxQueueOnly: "Antigravity tmux ставит дополнения в очередь.",
    agyWelcome:
      "Подключён к Antigravity. Пришли задачу или файл. Режим дополнений меняет /mode, настройки агента — /model и /effort.",
    claudeWelcome:
      "Подключён к Claude Code. Пришли задачу или файл. Сообщения ждут в очереди. /status показывает состояние моста, /stop прерывает задачу, /new начинает новый разговор.",
    claudeQueueOnly: "Claude Code ставит дополнения в очередь.",
    claudeUnsupported: "Эта команда недоступна для Claude Code. См. /help.",
    claudeAuth:
      "Claude Code требует входа через подписку. Выполни claude auth login от имени пользователя моста и пришли новое сообщение. Если ошибка входа повторится, перезапусти мост.",
    claudeSessionLost:
      "Claude Code не нашёл сохранённый разговор. Используй /new, чтобы начать новый разговор и сохранить историю в Telegram.",
    claudeVersionMismatch:
      "Claude Code слишком старый для моста. Выполни claude update на компьютере и отправь сообщение ещё раз.",
    cleanupFailed:
      "Мост не смог подтвердить завершение предыдущего процесса {agent}. Проверь процессы и журнал моста перед повтором.",
    claudeFailed:
      "Claude Code не завершил задачу. Выполни thc doctor и thc tail --lines 50. Проверь рабочие файлы перед повтором.",
    freehandWelcome:
      "Подключён к Freehand. Пришли задачу или файл. Сообщения ждут в очереди. /status показывает состояние моста, /stop прерывает задачу, /new начинает новый разговор, /compact сжимает контекст, настройки агента — /model и /effort.",
    freehandQueueOnly: "Freehand ставит дополнения в очередь.",
    freehandUnsupported: "Эта команда недоступна для Freehand. См. /help.",
    freehandAuth:
      "Freehand не вошёл в аккаунт для этой модели. Выполни freehand login от имени пользователя моста и пришли сообщение ещё раз.",
    freehandSessionLost:
      "Freehand не нашёл сохранённый разговор. Используй /new, чтобы начать новый разговор и сохранить историю в Telegram.",
    freehandVersionMismatch:
      "Мост не поддерживает эту версию Freehand. Выполни thc doctor, чтобы узнать требуемую версию.",
    freehandBusy:
      "Этот разговор сейчас выполняется в другом процессе Freehand. Дождись его завершения или закрой его и пришли сообщение ещё раз.",
    freehandFailed:
      "Freehand не завершил задачу. Выполни thc doctor и thc tail --lines 50. Проверь рабочие файлы перед повтором.",
    nothingToCompact: "Сжимать пока нечего: разговор ещё короткий.",
    commandNotStopped:
      "⚠️ Задача остановлена, но мост не смог подтвердить, что её команда завершилась. Проверь процессы, прежде чем продолжать.",
    codexModeBusy:
      '⚠️ Задача Codex, начатая в другом режиме, не закончена. Верни codex.adapter: "{mode}" в .thc/config.json, перезапусти мост и дождись её конца или останови её.',
    agySessionLost:
      "Сохранённый разговор Antigravity больше недоступен. Открыт новый разговор.",
    compactUncertain:
      "⚠️ Сжатие могло начаться. Проверь статус перед повтором.",
    help: "Помощь",
    welcome:
      "Подключён к Codex. Пиши задачи, присылай фото и файлы. Команды — в меню. Дополнения во время работы: /mode queue|steer, Queue (в очередь), Steer (сразу в работу). Формат: /format; в Rich цитаты фрагментов текста не передаются. Модель и глубину рассуждений Codex меняют /model и /effort, быстрый режим — /fast.",
    downloadFailed: "Файл не скачался",
    tooLarge: "Telegram не даёт боту скачать файлы больше 20 МиБ",
    resolvedElsewhere: "Решено в терминале",
    allowed: "Ты разрешил",
    denied: "Ты запретил",
    expired: "Истекло, отклонено",
    deliveryAfterError: "(доставка после ошибки)",
    queue: "Ждут",
    acknowledged: "Учёл дополнение",
    submitting: "⏳ Передаю сообщение агенту",
    terminalWorking: "🖥 Работаю по задаче из терминала",
    continuing: "Продолжаю задачу",
    newDeferred: "Новый разговор начнётся после этой задачи",
    stalled: "Нет новостей",
    effortShort: "глубина",
    fastShort: "быстро",
    stalledHint: "/stop прервёт задачу",
    running: "Запускаю",
    reading: "Читаю",
    editing: "Редактирую файлы",
    inputFailed:
      "⚠️ Не смог передать сообщение агенту: {agent} не принимает ввод. Подробности: thc doctor",
    idle: "Свободен",
    newStarted: "Новый разговор начат. Переписка сохранена.",
    queueMode: "Дополнения: Queue (в очередь)",
    steerMode: "Дополнения: Steer (сразу в работу)",
    chooseQueue: "Queue (в очередь)",
    chooseSteer: "Steer (сразу в работу)",
    closed: "Не применилось: запрос уже закрыт",
    reactions: "Реакции учитываются в разговоре.",
    welcomePrompt: "Напиши что-нибудь, чтобы проверить.",
    moreLines: "ещё строк",
    file: "файл",
    photo: "фото",
    voice: "голосовое сообщение",
  },
} satisfies Record<Language, Record<string, string>>;
type Assert<T extends true> = T;
export type CatalogParity = Assert<
  keyof typeof catalog.en extends keyof typeof catalog.ru
    ? keyof typeof catalog.ru extends keyof typeof catalog.en
      ? true
      : false
    : false
>;

/** Puts the name of the configured agent into a text shared by all of them. */
export function withAgent(text: string, agent: string): string {
  return text.replaceAll("{agent}", () => agent);
}
