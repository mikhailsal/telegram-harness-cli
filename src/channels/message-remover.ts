import type { Store, Transient } from "../store/index.js";
import { classifyTelegramError } from "./telegram.js";
import type { TelegramChannel } from "./telegram.js";

const FIRST_RETRY_MS = 5000;
const LONGEST_RETRY_MS = 5 * 60 * 1000;
// A bot cannot delete a message older than 48 hours.
const GIVE_UP_MS = 48 * 60 * 60 * 1000;

/** The time to the next attempt, or undefined if another one cannot help. */
function retryDelay(error: unknown, ageMs: number): number | undefined {
  const { kind, retryAfter = 0 } = classifyTelegramError(error);
  if (kind !== "network" && kind !== "server" && kind !== "rate-limit") return;
  if (ageMs >= GIVE_UP_MS) return;
  // The age doubles with each attempt, so a long outage costs few requests.
  const pause = Math.min(Math.max(ageMs, FIRST_RETRY_MS), LONGEST_RETRY_MS);
  return Math.max(pause, retryAfter * 1000);
}

/**
 * Deletes messages. One that could not be deleted because of a passing error
 * gets a record of its own, so the caller can drop or reuse the old record.
 */
export class MessageRemover {
  private readonly channel: TelegramChannel;
  private readonly store: Store;
  private readonly now: () => Date;
  constructor(channel: TelegramChannel, store: Store, now: () => Date) {
    this.channel = channel;
    this.store = store;
    this.now = now;
  }
  async delete(chatId: string, messageId: number): Promise<void> {
    const id = `undeleted/${chatId}/${String(messageId)}`;
    try {
      await this.channel.delete(chatId, messageId);
    } catch (error) {
      if (this.keep(id, chatId, messageId, error)) return;
      await this.removeButtons(chatId, messageId);
    }
    this.store.deleteTransient(id);
  }
  /** Tries again to delete the messages whose time has come. */
  async retry(rows: Transient[], now: Date): Promise<void> {
    for (const row of rows) {
      if (!row.expiresAt || row.expiresAt > now.toISOString()) continue;
      if (row.messageId === null) this.store.deleteTransient(row.id);
      else await this.delete(row.chatId, row.messageId);
    }
  }
  private keep(
    id: string,
    chatId: string,
    messageId: number,
    error: unknown,
  ): boolean {
    const now = this.now();
    const known = this.store.listTransients().find((row) => row.id === id);
    const createdAt = known?.createdAt ?? now.toISOString();
    const delay = retryDelay(error, now.getTime() - Date.parse(createdAt));
    if (delay === undefined) return false;
    const expiresAt = new Date(now.getTime() + delay).toISOString();
    if (known) this.store.moveTransient(id, id, expiresAt);
    else
      this.store.putTransient({
        id,
        kind: "undeleted",
        chatId,
        createdAt,
        expiresAt,
      });
    this.store.setTransientMessage(id, messageId, createdAt);
    return true;
  }
  private async removeButtons(
    chatId: string,
    messageId: number,
  ): Promise<void> {
    try {
      await this.channel.bot.api.editMessageReplyMarkup(chatId, messageId, {
        reply_markup: { inline_keyboard: [] },
      });
    } catch {
      /* the message stays: Telegram does not let the bot change it */
    }
  }
}
