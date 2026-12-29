import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readUpdateCache, updateCommandName } from "./update.js";
import { catalog, transientIntent, withAgent } from "../channels/index.js";
import type { ChannelEvent } from "../channels/index.js";
import type { Turn } from "../store/index.js";
import { acknowledge } from "./callback.js";
import type { RuntimeContext } from "./context.js";
import { consumeTurnInbox } from "./queue.js";
import {
  CompactRejectedError,
  NothingToCompactError,
} from "../adapters/contract.js";
import { harnessDefinition } from "../harnesses/registry.js";
import { menuCommands } from "../harnesses/telegram.js";
import { decideFormat, showFormat } from "./format-command.js";
import { saveCompletion } from "./command-completions.js";
import {
  compactionExpected,
  expectCompaction,
  stopExpectedCompaction,
} from "./pending-compaction.js";
import {
  applySetting,
  desiredSettings,
  effectiveSettings,
} from "./settings-audit.js";
import type { Serialize } from "./harness-settings-runner.js";
import { later, readRunning, releaseHold } from "./harness-settings-runner.js";
import { runSettingsCommand } from "./harness-settings-command.js";
import { decideRecover, decideSettingsCard } from "./harness-settings-cards.js";
import { settingsStatusLines } from "./harness-settings-notice.js";
import { runUsageCommand } from "./usage-command.js";
export interface CommandDelivery {
  serialize?: Serialize | undefined;
  finish(
    turn: Turn,
    status: "completed" | "failed" | "cancelled" | "interrupted",
    text: string,
    options?: { silent?: boolean; replyToMessageId?: number },
  ): boolean;
}
type Command = Extract<ChannelEvent, { kind: "command" }>;
export class Commands {
  constructor(privateContext: RuntimeContext, delivery: CommandDelivery) {
    this.ctx = privateContext;
    this.delivery = delivery;
  }
  private readonly ctx: RuntimeContext;
  private readonly delivery: CommandDelivery;
  private get harness() {
    return harnessDefinition(this.ctx.config);
  }
  async run(event: Command): Promise<void> {
    const active = this.ctx.store.listTurns([
      "submitting",
      "active",
      "uncertain",
    ]);
    if (event.command === "stop") {
      await this.handleStop(event, active);
      return;
    }
    if (event.command === "new") {
      await this.newSession(event, active);
      return;
    }
    if (event.command === "mode") {
      await this.mode(event);
      return;
    }
    if (event.command === "compact") {
      await this.compact(event);
      return;
    }
    if (await this.settingsCommand(event)) return;
    if (event.command === "start") {
      await this.ctx.transient.send(
        transientIntent(
          `welcome/${String(event.updateId)}`,
          "welcome",
          event.chatId,
          this.ctx.now(),
        ),
        this.welcome(event),
      );
      return;
    }
    if (event.command === "status") {
      await this.status(event);
      return;
    }
    if (event.command === "usage") {
      await runUsageCommand(
        this.ctx,
        this.delivery.serialize,
        event.language,
        (text) => this.reply(event, text),
      );
      return;
    }
    if (event.command === "help") await this.reply(event, this.welcome(event));
  }
  private welcome(event: Command): string {
    return this.harness.telegram.welcome(catalog[event.language]);
  }
  // The harness's own reply to a command it does not have.
  private unsupported(event: Command): string | undefined {
    const command = menuCommands.find((name) => name === event.command);
    return command
      ? this.harness.telegram.unsupported?.[command]?.(catalog[event.language])
      : undefined;
  }
  private async settingsCommand(event: Command): Promise<boolean> {
    const unsupported = this.unsupported(event);
    if (unsupported) await this.reply(event, unsupported);
    else if (event.command === "format") await showFormat(this.ctx, event);
    else if (["model", "effort", "fast"].includes(event.command))
      await runSettingsCommand(this.ctx, this.delivery.serialize, event);
    else return false;
    return true;
  }
  private async newSession(event: Command, active: Turn[]): Promise<void> {
    releaseHold(this.ctx);
    if (
      active.length ||
      !this.ctx.adapterReady ||
      compactionExpected(this.ctx)
    ) {
      saveCompletion(this.ctx, "deferred-new-command", event);
      this.ctx.store.setCursor("deferred-new", "1");
    } else {
      const outcome = await this.ctx.rotateSession(event.updateId);
      const strings = catalog[event.language];
      await this.reply(
        event,
        outcome === "cleanup-failed"
          ? withAgent(strings.cleanupFailed, this.harness.displayName)
          : strings.newStarted,
      );
    }
  }
  private async compact(event: Command): Promise<void> {
    const compact = this.ctx.adapter.compact?.bind(this.ctx.adapter);
    if (
      !this.ctx.adapterReady ||
      !compact ||
      !this.ctx.adapter.capabilities.has("compact")
    ) {
      await this.reply(
        event,
        this.unsupported(event) ?? catalog[event.language].compactRejected,
      );
      return;
    }
    const key = `compact-intent/${String(event.updateId)}`;
    if (this.ctx.store.getCursor(key)) return;
    this.ctx.store.setCursor(key, "1");
    try {
      await compact(desiredSettings(this.ctx));
      expectCompaction(this.ctx);
    } catch (error) {
      if (error instanceof NothingToCompactError) {
        await this.reply(event, catalog[event.language].nothingToCompact);
        return;
      }
      this.ctx.log("compact.failed", {
        code: error instanceof CompactRejectedError ? "rejected" : "uncertain",
      });
      await this.reply(
        event,
        error instanceof CompactRejectedError
          ? catalog[event.language].compactRejected
          : catalog[event.language].compactUncertain,
      );
    }
  }
  // With a configurable adapter the model lines need a thread/read, which
  // runs outside the engine queue like every settings read.
  private async status(event: Command): Promise<void> {
    const adapter = this.ctx.adapter;
    const configurable = adapter.capabilities.has("configure");
    if (!configurable || !this.ctx.adapterReady) {
      await this.statusReply(event, configurable, undefined);
      return;
    }
    later(
      this.ctx,
      this.delivery.serialize,
      (signal) => readRunning(this.ctx, signal),
      async (outcome) => {
        await this.statusReply(
          event,
          true,
          outcome.ok ? outcome.value : undefined,
        );
      },
    );
  }
  private async statusReply(
    event: Command,
    configurable: boolean,
    running: Parameters<typeof settingsStatusLines>[2],
  ): Promise<void> {
    const strings = catalog[event.language];
    const active = this.ctx.store.listTurns([
      "submitting",
      "active",
      "uncertain",
    ]);
    const mode = effectiveSettings(this.ctx, event.chatId).mode;
    const modeLabel =
      mode === "steer" ? strings.chooseSteer : strings.chooseQueue;
    const session = this.ctx.store.getSession(this.ctx.sessionId);
    const update = await this.availableUpdate();
    const { telegram } = this.harness;
    await this.reply(
      event,
      [
        `${strings.statusFolder}: ${this.ctx.directory}`,
        `${strings.statusHarness}: ${telegram.statusLabel(this.ctx.config)}`,
        telegram.statusNote?.(strings) ?? "",
        `${strings.statusMode}: ${modeLabel}`,
        ...(configurable
          ? settingsStatusLines(this.ctx, event.language, running)
          : []),
        active.length ? strings.working : strings.idle,
        session?.startedAt ?? "",
        update ? `${update}: ${updateCommandName}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  private async availableUpdate(): Promise<string | undefined> {
    if (!this.ctx.config.update_check) return;
    try {
      const cache = await readUpdateCache(this.ctx.directory);
      if (!cache?.updateAvailable || !cache.latestVersion) return;
      const version = (
        await readFile(join(this.ctx.directory, ".thc", "version"), "utf8")
      ).trim();
      return version === cache.currentVersion ? cache.latestVersion : undefined;
    } catch {
      return;
    }
  }
  private async handleStop(event: Command, active: Turn[]): Promise<void> {
    const { stopUnsupported } = this.harness.telegram;
    if (stopUnsupported)
      await this.reply(event, stopUnsupported(catalog[event.language]));
    else this.stop(active);
  }
  private stop(active: Turn[]): void {
    stopExpectedCompaction(this.ctx);
    for (const turn of this.ctx.store.listTurns(["queued"])) {
      if (turn.entityId !== this.ctx.entityId) continue;
      if (this.delivery.finish(turn, "cancelled", "", { silent: true }))
        consumeTurnInbox(this.ctx, turn.id);
    }
    for (const turn of active) {
      if (turn.entityId !== this.ctx.entityId) continue;
      this.ctx.store.setCursor(`user-stop/${turn.id}`, "1");
      this.ctx.store.setCursor("stop-pending", "1");
    }
  }
  private async mode(event: Command): Promise<void> {
    const mode = event.arguments.trim().toLowerCase();
    const strings = catalog[event.language];
    const { queueOnly } = this.harness.telegram;
    if (queueOnly) {
      await this.reply(event, queueOnly(strings));
      return;
    }
    if (mode !== "queue" && mode !== "steer") {
      await this.modeChooser(event);
      return;
    }
    applySetting(this.ctx, event, "mode", mode);
    const current = effectiveSettings(this.ctx, event.chatId).mode;
    await this.reply(
      event,
      current === "steer" ? strings.steerMode : strings.queueMode,
    );
  }
  private async modeChooser(event: Command): Promise<void> {
    const strings = catalog[event.language];
    const intent = transientIntent(
      `command/${String(event.updateId)}`,
      "command",
      event.chatId,
      this.ctx.now(),
    );
    await this.ctx.transient.create(
      intent,
      async () =>
        (
          await this.ctx.channel.bot.api.sendMessage(
            event.chatId,
            strings.mode,
            {
              reply_markup: {
                inline_keyboard: [
                  [
                    { text: strings.chooseQueue, callback_data: "mode:queue" },
                    { text: strings.chooseSteer, callback_data: "mode:steer" },
                  ],
                ],
              },
            },
          )
        ).message_id,
    );
  }
  async decision(
    event: Extract<ChannelEvent, { kind: "decision" }>,
  ): Promise<boolean> {
    if (await decideFormat(this.ctx, event)) return true;
    if (await decideSettingsCard(this.ctx, this.delivery.serialize, event))
      return true;
    if (await decideRecover(this.ctx, this.delivery.serialize, event))
      return true;
    const match = /^mode:(queue|steer)$/u.exec(event.data);
    if (!match?.[1]) return false;
    const card = this.ctx.store
      .listTransients()
      .find(
        (row) =>
          row.kind === "command" &&
          row.chatId === event.chatId &&
          row.messageId === event.messageId,
      );
    if (!card || this.harness.telegram.queueOnly) {
      await acknowledge(
        this.ctx,
        event.callbackId,
        catalog[event.language].stale,
      );
      return true;
    }
    const mode = match[1] === "steer" ? "steer" : "queue";
    applySetting(this.ctx, event, "mode", mode);
    await acknowledge(this.ctx, event.callbackId);
    const strings = catalog[event.language];
    const current = effectiveSettings(this.ctx, event.chatId).mode;
    try {
      await this.ctx.channel.bot.api.editMessageText(
        event.chatId,
        event.messageId,
        current === "steer" ? strings.steerMode : strings.queueMode,
        { reply_markup: { inline_keyboard: [] } },
      );
    } catch {
      this.ctx.log("mode.panel-edit-failed");
    }
    return true;
  }
  private async reply(event: Command, text: string): Promise<void> {
    await this.ctx.transient.send(
      transientIntent(
        `command/${String(event.updateId)}`,
        "command",
        event.chatId,
        this.ctx.now(),
      ),
      text,
    );
  }
}
