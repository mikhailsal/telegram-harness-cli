import { GrammyError } from "grammy";
import type { Store, TransientInput } from "../store/index.js";
import { MessageRemover } from "./message-remover.js";
import type { TelegramChannel } from "./telegram.js";

export function transientIntent(
  id: string,
  kind: TransientInput["kind"],
  chatId: string,
  now: Date,
): TransientInput {
  const duration =
    kind === "welcome"
      ? 47 * 60 * 60 * 1000
      : kind === "command"
        ? 10 * 60 * 1000
        : null;
  return {
    id,
    kind,
    chatId,
    createdAt: now.toISOString(),
    expiresAt:
      duration === null
        ? null
        : new Date(now.getTime() + duration).toISOString(),
  };
}
export class TransientManager {
  private readonly channel: TelegramChannel;
  private readonly store: Store;
  private readonly now: () => Date;
  private readonly remover: MessageRemover;
  constructor(
    channel: TelegramChannel,
    store: Store,
    now: () => Date = () => new Date(),
  ) {
    this.channel = channel;
    this.store = store;
    this.now = now;
    this.remover = new MessageRemover(channel, store, now);
  }
  registerExisting(intent: TransientInput, messageId: number): void {
    if (this.store.putTransient(intent))
      this.store.setTransientMessage(intent.id, messageId, intent.createdAt);
  }
  async removeKind(
    kind: TransientInput["kind"],
    chatId?: string,
  ): Promise<void> {
    for (const row of this.store.listTransients())
      if (row.kind === kind && (chatId === undefined || row.chatId === chatId))
        await this.remove(row.id);
  }
  async send(
    intent: TransientInput,
    text: string,
  ): Promise<number | undefined> {
    return this.create(
      intent,
      async () =>
        (
          await this.channel.bot.api.sendMessage(intent.chatId, text, {
            disable_notification:
              intent.kind !== "welcome" &&
              intent.kind !== "approval" &&
              intent.kind !== "question",
          })
        ).message_id,
    );
  }
  async create(
    intent: TransientInput,
    send: () => Promise<number>,
  ): Promise<number | undefined> {
    const key = `transient-retry/${intent.id}`;
    if (!this.store.putTransient(intent)) {
      const row = this.store
        .listTransients()
        .find((item) => item.id === intent.id);
      if (row?.messageId != null) return row.messageId;
      const retryAt = this.store.getCursor(key);
      if (!retryAt || retryAt > this.now().toISOString()) return undefined;
    }
    // Clear before the external side effect: a crash here is conservatively ambiguous.
    this.store.setCursor(key, "");
    try {
      const messageId = await send();
      if (
        !this.store.setTransientMessage(
          intent.id,
          messageId,
          this.now().toISOString(),
        )
      ) {
        const current = this.store
          .listTransients()
          .find((row) => row.id === intent.id);
        if (current?.messageId !== messageId)
          await this.remover.delete(intent.chatId, messageId);
        return current?.messageId ?? undefined;
      }
      return messageId;
    } catch (error) {
      this.recordRejection(key, error);
      throw error;
    }
  }
  /** Sends a message that `sweep` deletes once `visibleMs` have passed. */
  async createBrief(
    intent: TransientInput,
    visibleMs: number,
    send: () => Promise<number>,
  ): Promise<number | undefined> {
    const messageId = await this.create(intent, send);
    if (messageId === undefined) return undefined;
    // The next message with this id must neither reuse this one nor delete it
    // before its time.
    this.store.moveTransient(
      intent.id,
      `${intent.id}/${String(messageId)}`,
      new Date(this.now().getTime() + visibleMs).toISOString(),
    );
    return messageId;
  }
  private recordRejection(key: string, error: unknown): void {
    if (
      !(error instanceof GrammyError) ||
      error.error_code < 400 ||
      error.error_code >= 500 ||
      error.error_code === 408
    )
      return;
    const seconds =
      error.error_code === 429 ? (error.parameters.retry_after ?? 1) : 1;
    this.store.setCursor(
      key,
      new Date(this.now().getTime() + seconds * 1000).toISOString(),
    );
  }
  async repost(
    id: string,
    now: Date,
    sendSilent: () => Promise<number>,
  ): Promise<boolean> {
    await this.cleanupReposts(id);
    const row = this.store.listTransients().find((item) => item.id === id);
    if (
      row?.messageId == null ||
      !row.sentAt ||
      now.getTime() - Date.parse(row.sentAt) < 47 * 60 * 60 * 1000
    )
      return false;
    const intent: TransientInput = {
      id: `${id}/repost/${String(row.messageId)}`,
      kind: row.kind,
      chatId: row.chatId,
      createdAt: now.toISOString(),
      expiresAt: null,
    };
    const nextId = await this.create(intent, sendSilent);
    if (nextId === undefined) return false;
    if (
      !this.store.replaceTransientMessage(
        id,
        row.messageId,
        nextId,
        now.toISOString(),
        row.expiresAt,
      )
    )
      return false;
    await this.cleanupReposts(id);
    return true;
  }
  private async cleanupReposts(id: string): Promise<void> {
    const rows = this.store.listTransients();
    const current = rows.find((row) => row.id === id);
    for (const replacement of rows) {
      const prefix = `${id}/repost/`;
      if (
        !replacement.id.startsWith(prefix) ||
        replacement.messageId === null ||
        replacement.messageId !== current?.messageId
      )
        continue;
      const oldId = Number(replacement.id.slice(prefix.length));
      if (Number.isSafeInteger(oldId))
        await this.remover.delete(replacement.chatId, oldId, replacement.id);
      this.store.deleteTransient(replacement.id);
    }
  }
  async remove(id: string): Promise<void> {
    if (id.startsWith("command-input/")) {
      for (const row of this.store.listTransients()) {
        if (row.id !== id && !row.id.startsWith(`${id}/repost/`)) continue;
        this.store.deleteTransient(row.id);
        this.store.setCursor(`transient-retry/${row.id}`, "");
      }
      return;
    }
    await this.cleanupReposts(id);
    const rows = this.store.listTransients();
    const row = rows.find((item) => item.id === id);
    if (!row) return;
    for (const replacement of rows.filter((item) =>
      item.id.startsWith(`${id}/repost/`),
    )) {
      if (
        replacement.messageId !== null &&
        replacement.messageId !== row.messageId
      )
        await this.remover.delete(
          replacement.chatId,
          replacement.messageId,
          replacement.id,
        );
      this.store.deleteTransient(replacement.id);
      this.store.setCursor(`transient-retry/${replacement.id}`, "");
    }
    this.clearRetry(id);
    if (row.messageId === null) this.store.deleteTransient(id);
    else await this.remover.delete(row.chatId, row.messageId, id);
  }
  /** Only if it is set: an ID used once must not leave an empty row for good. */
  private clearRetry(id: string): void {
    const key = `transient-retry/${id}`;
    if (this.store.getCursor(key)) this.store.setCursor(key, "");
  }
  async sweep(now: Date): Promise<void> {
    const rows = this.store.listTransients();
    const undeleted = rows.filter((row) => row.kind === "undeleted");
    for (const row of rows)
      if (
        row.kind !== "undeleted" &&
        row.expiresAt &&
        row.expiresAt <= now.toISOString()
      )
        await this.remove(row.id);
    await this.remover.retry(undeleted, now);
  }
}
