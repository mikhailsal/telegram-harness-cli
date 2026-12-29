import { classifyTelegramError } from "./telegram.js";
import type { TelegramChannel } from "./telegram.js";
import type { TransientManager } from "./transient.js";
import type { TelegramMessageFormat } from "./types.js";

// Telegram limits how often a bot writes to a chat. A status that changes every
// second for hours can use that limit up and hold back the answer itself, so a
// long task updates less often. A draft disappears after 30 seconds without an
// update, which bounds the longest pause.
function updateInterval(ageMs: number): number {
  if (ageMs < 60_000) return 1000;
  return ageMs < 600_000 ? 5000 : 20_000;
}
// Telegram Web A notes a new message as the last one only 350 ms after it comes,
// or a second later in a background tab. If the message is deleted before that,
// the client takes the chat for an empty one: START replaces the message field.
const DISCARD_VISIBLE_MS = 2000;
export class ChannelStatus {
  private readonly channel: TelegramChannel;
  private readonly chatId: number;
  private readonly draftId: number;
  private readonly transient: TransientManager | undefined;
  private readonly transientId: string | undefined;
  private readonly now: () => Date;
  private readonly format: TelegramMessageFormat;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private text = "";
  private last = 0;
  private readonly startedAt: number;
  private skipInterval = false;
  private lostDrafts = 0;
  private messageId: number | undefined;
  private draftEnabled = true;
  private busy = false;
  private pending: Promise<void> | undefined;
  private revision = 0;
  private stopped = false;
  private paused = false;
  private retryAt = 0;
  private repostCheckAt = 0;
  private recoveredUntil = 0;
  constructor(
    channel: TelegramChannel,
    chatId: number,
    draftId: number,
    transient?: TransientManager,
    transientId?: string,
    mode: "draft" | "message" = "draft",
    now: () => Date = () => new Date(),
    format: TelegramMessageFormat = "rich",
  ) {
    this.channel = channel;
    this.chatId = chatId;
    this.draftId = draftId;
    this.transient = transient;
    this.transientId = transientId;
    this.draftEnabled = mode === "draft";
    this.now = now;
    this.startedAt = now().getTime();
    this.format = format;
  }
  update(text: string, force = false): void {
    if (this.paused) {
      this.text = text;
      this.revision++;
      return;
    }
    if (
      !force &&
      this.text === text &&
      !this.stopped &&
      this.heartbeat &&
      this.retryAt <= this.now().getTime()
    )
      return;
    this.text = text;
    this.revision++;
    this.stopped = false;
    this.heartbeat ??= setInterval(() => {
      if (!this.timer) void this.flush();
    }, 20_000);
    this.timer ??= setTimeout(
      () => {
        this.timer = undefined;
        void this.flush();
      },
      Math.max(
        0,
        this.interval() - (this.now().getTime() - this.last),
        this.retryAt - this.now().getTime(),
      ),
    );
  }
  // A status that moved below a new message, or whose last update was lost,
  // shows up again without the pause.
  private interval(): number {
    return this.skipInterval
      ? 1000
      : updateInterval(this.now().getTime() - this.startedAt);
  }
  private async flush(): Promise<void> {
    if (this.stopped || this.paused || this.busy) return;
    if (this.now().getTime() < this.retryAt) {
      this.update(this.text, true);
      return;
    }
    this.busy = true;
    const revision = this.revision;
    this.pending = this.sendStatus();
    try {
      await this.pending;
    } finally {
      this.pending = undefined;
      this.busy = false;
      this.scheduleChanged(revision);
    }
  }
  private scheduleChanged(revision: number): void {
    if (
      !this.stopped &&
      !this.paused &&
      this.revision !== revision &&
      !this.timer
    )
      this.update(this.text, true);
  }
  private async sendStatus(): Promise<void> {
    this.last = this.now().getTime();
    this.skipInterval = false;
    if (this.draftEnabled) {
      try {
        if (this.format === "rich")
          await this.channel.draft(this.chatId, this.draftId, this.text);
        else
          await this.channel.draft(
            this.chatId,
            this.draftId,
            this.text,
            this.format,
          );
        this.lostDrafts = 0;
        return;
      } catch (error) {
        if (this.retry(error) || this.retryDraft(error)) return;
        this.draftEnabled = false;
      }
    }
    try {
      await this.repostIfNeeded();
      if (this.messageId !== undefined)
        await this.channel.edit(String(this.chatId), this.messageId, this.text);
      else if (this.transient && this.transientId)
        await this.createTransient(this.transient, this.transientId);
      else
        this.messageId = (
          await this.channel.bot.api.sendMessage(this.chatId, this.text, {
            disable_notification: true,
          })
        ).message_id;
      await this.channel.typing(String(this.chatId));
    } catch (error) {
      this.retry(error);
    }
  }
  private async createTransient(
    transient: TransientManager,
    id: string,
  ): Promise<void> {
    const outcome = { sent: false };
    this.messageId = await transient.create(
      {
        id,
        kind: "status",
        chatId: String(this.chatId),
        createdAt: this.now().toISOString(),
        expiresAt: null,
      },
      async () => {
        const message = await this.channel.bot.api.sendMessage(
          this.chatId,
          this.text,
          { disable_notification: true },
        );
        outcome.sent = true;
        return message.message_id;
      },
    );
    if (!outcome.sent && this.messageId !== undefined) {
      const current = await this.repostIfNeeded();
      if (current !== undefined)
        await this.channel.edit(String(this.chatId), current, this.text);
    }
  }
  private async repostIfNeeded(): Promise<number | undefined> {
    if (!this.transient || !this.transientId || this.messageId === undefined)
      return;
    const now = this.now();
    if (now.getTime() < this.repostCheckAt) return this.messageId;
    this.repostCheckAt = now.getTime() + 60_000;
    const send = async (): Promise<number> =>
      (
        await this.channel.bot.api.sendMessage(this.chatId, this.text, {
          disable_notification: true,
        })
      ).message_id;
    if (!(await this.transient.repost(this.transientId, now, send)))
      return this.messageId;
    this.messageId = await this.transient.create(
      {
        id: this.transientId,
        kind: "status",
        chatId: String(this.chatId),
        createdAt: now.toISOString(),
        expiresAt: null,
      },
      send,
    );
    return this.messageId;
  }
  private retry(error: unknown): boolean {
    const result = classifyTelegramError(error);
    if (this.stopped || result.kind !== "rate-limit") return false;
    this.retryAt = this.now().getTime() + (result.retryAfter ?? 1) * 1000;
    this.update(this.text, true);
    return true;
  }
  // A draft keeps its ID, so sending it again updates the same status even if
  // Telegram did receive the lost request. A message would appear twice.
  private retryDraft(error: unknown): boolean {
    // The task has ended: no retry, and no message instead of the draft.
    if (this.stopped) return true;
    const { kind } = classifyTelegramError(error);
    if (kind !== "network" && kind !== "server") return false;
    // An update during the request may have set a timer with the usual pause. A
    // long task cannot wait for it: the draft would disappear. In a long outage
    // the pause applies again, so that the requests stay few.
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.skipInterval = ++this.lostDrafts <= 5;
    // Counted from the request: one that failed slowly has used up the wait.
    this.retryAt = this.last + 3000;
    this.update(this.text, true);
    return true;
  }
  async pause(): Promise<void> {
    this.paused = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.timer = undefined;
    this.heartbeat = undefined;
    await this.pending;
  }
  usesFormat(format: TelegramMessageFormat): boolean {
    return this.format === format;
  }
  resume(): void {
    if (!this.paused || this.stopped) return;
    this.paused = false;
    this.skipInterval = true;
    this.update(this.text, true);
  }
  private async discardDraft(recovered: boolean): Promise<boolean> {
    const now = this.now().getTime();
    if (recovered && !this.recoveredUntil) this.recoveredUntil = now + 30000;
    if (
      !this.channel.hasDraft(String(this.chatId), this.draftId) &&
      this.recoveredUntil <= now
    )
      return true;
    const send = (): Promise<number> =>
      this.channel.finalizeDraft(
        this.chatId,
        this.draftId,
        this.text,
        this.format,
      );
    try {
      if (this.transient && this.transientId) {
        const messageId = await this.transient.createBrief(
          {
            id: `${this.transientId}/discard`,
            kind: "status",
            chatId: String(this.chatId),
            createdAt: this.now().toISOString(),
            expiresAt: new Date(now + 30000).toISOString(),
          },
          DISCARD_VISIBLE_MS,
          send,
        );
        if (messageId === undefined) return false;
      } else this.messageId = await send();
      return true;
    } catch {
      return false;
    }
  }
  async detach(recovered = false): Promise<boolean> {
    await this.pause();
    if (!(await this.discardDraft(recovered))) return false;
    await this.removeMessage();
    return true;
  }
  async stop(
    draft: "preserve" | "discard" | "recover" = "preserve",
  ): Promise<boolean> {
    this.stopped = true;
    await this.pause();
    if (draft !== "preserve" && !(await this.discardDraft(draft === "recover")))
      return false;
    await this.removeMessage();
    return true;
  }
  private async removeMessage(): Promise<void> {
    if (this.transient && this.transientId)
      await this.transient.remove(this.transientId);
    else if (this.messageId !== undefined) {
      try {
        await this.channel.delete(String(this.chatId), this.messageId);
      } catch {
        /* best effort */
      }
    }
    this.messageId = undefined;
  }
}
