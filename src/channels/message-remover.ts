import type { Store, Transient, UndeletedMessage } from "../store/index.js";
import { classifyTelegramError } from "./telegram.js";
import type { TelegramChannel } from "./telegram.js";

// Longer than a request can last, so no retry starts while the first one runs.
const UNANSWERED_MS = 35 * 1000;
const FIRST_RETRY_MS = 5000;
const LONGEST_RETRY_MS = 5 * 60 * 1000;
// A bot cannot delete a message older than 48 hours.
const GIVE_UP_MS = 48 * 60 * 60 * 1000;

/** The time to the next attempt, or undefined if another one cannot help. */
function retryDelay(error: unknown, ageMs: number): number | undefined {
  const { kind, retryAfter = 0 } = classifyTelegramError(error);
  if (kind !== "network" && kind !== "server" && kind !== "rate-limit") return;
  // The age doubles with each attempt, so a long outage costs few requests.
  const pause = Math.min(Math.max(ageMs, FIRST_RETRY_MS), LONGEST_RETRY_MS);
  return Math.max(pause, retryAfter * 1000);
}

/**
 * Deletes messages. Each one first gets a record of its own, which stays until
 * Telegram has deleted the message or refused for good. So the message is not
 * forgotten when the request fails or the bridge dies while it waits.
 */
export class MessageRemover {
  private readonly channel: TelegramChannel;
  private readonly store: Store;
  private readonly now: () => Date;
  private pausedUntil = "";
  constructor(channel: TelegramChannel, store: Store, now: () => Date) {
    this.channel = channel;
    this.store = store;
    this.now = now;
  }
  /** `recordId` is the record the message had until now; it goes away. */
  async delete(
    chatId: string,
    messageId: number,
    recordId?: string,
  ): Promise<void> {
    const now = this.now();
    const row: UndeletedMessage = {
      id: `undeleted/${chatId}/${String(messageId)}`,
      chatId,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + UNANSWERED_MS).toISOString(),
      messageId,
    };
    this.store.putUndeleted(row, recordId);
    await this.attempt(row);
  }
  /**
   * Tries again to delete the message that has waited longest. Only one: the
   * engine waits for the answer, up to 30 seconds on a hanging connection. A
   * failure holds up the other messages too, as they would likely fail as well.
   */
  async retry(rows: Transient[], now: Date): Promise<void> {
    const time = now.toISOString();
    if (time < this.pausedUntil) return;
    const [row] = rows
      .flatMap(({ id, chatId, createdAt, messageId, expiresAt }) =>
        messageId !== null && expiresAt && expiresAt <= time
          ? [{ id, chatId, createdAt, messageId, expiresAt }]
          : [],
      )
      .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
    if (row) await this.attempt(row);
  }
  private async attempt(row: UndeletedMessage): Promise<void> {
    const age = (): number => this.now().getTime() - Date.parse(row.createdAt);
    try {
      if (age() >= GIVE_UP_MS) await this.removeButtons(row);
      else await this.channel.delete(row.chatId, row.messageId);
    } catch (error) {
      const delay = retryDelay(error, age());
      if (delay !== undefined) {
        const expiresAt = new Date(this.now().getTime() + delay).toISOString();
        this.store.putUndeleted({ ...row, expiresAt });
        if (expiresAt > this.pausedUntil) this.pausedUntil = expiresAt;
        return;
      }
      await this.removeButtons(row);
    }
    this.store.deleteTransient(row.id);
  }
  private async removeButtons(row: UndeletedMessage): Promise<void> {
    try {
      await this.channel.bot.api.editMessageReplyMarkup(
        row.chatId,
        row.messageId,
        { reply_markup: { inline_keyboard: [] } },
      );
    } catch {
      /* the message stays: Telegram does not let the bot change it */
    }
  }
}
