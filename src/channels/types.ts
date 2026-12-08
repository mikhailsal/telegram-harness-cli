import type { ProtectedFile } from "./render-media.js";

export type Language = "ru" | "en";
export type TelegramMessageFormat = "rich" | "regular";
export interface ChannelAttachment {
  kind: "photo" | "document" | "voice" | "audio" | "video";
  fileId: string;
  fileUniqueId: string;
  fileName?: string;
  fileSize?: number;
}
export interface EventBase {
  updateId: number;
  chatId: string;
  userId: string;
  messageId: number;
  sentAt: string;
  language: Language;
}
export type ChannelEvent =
  | (EventBase & {
      kind: "message";
      text: string;
      attachments: ChannelAttachment[];
      reply?: string;
      replyToMessageId?: number;
      replyToBot?: boolean;
      replySource?: { sentAt: string; text: string };
      replyAuthor?: string;
      replySentAt?: string;
      quote?: string;
      forward?: string;
      forwardAuthor?: string;
      forwardSentAt?: string;
      mediaGroupId?: string;
    })
  | (EventBase & { kind: "command"; command: string; arguments: string })
  | (EventBase & { kind: "decision"; callbackId: string; data: string })
  | (EventBase & { kind: "generation-stopped" })
  | (EventBase & { kind: "reaction"; reactions: string[] });
export interface ChannelPollResult {
  events: ChannelEvent[];
  nextOffset: number;
}
export interface TelegramChannelOptions {
  token: string;
  signal?: AbortSignal;
  allowedUserIds: readonly (string | number)[];
  apiRoot?: string;
  fetch?: typeof fetch;
  language?: Language;
  hiddenTags?: readonly string[];
  log?: (event: string, details: Record<string, unknown>) => void;
}
export interface DeliveryResult {
  messageIds: number[];
  visibleText: string;
}
export interface InlineButton {
  text: string;
  callback_data: string;
}
/** Bot API options shared by every message a chunk is sent as. */
export interface SendExtra {
  disable_notification: boolean;
  reply_parameters?: {
    message_id: number;
    allow_sending_without_reply?: boolean;
  };
  reply_markup?: { inline_keyboard: InlineButton[][] };
}
export interface SendOptions {
  finalDraftId?: number;
  consumeDraft?: boolean;
  existingMessageId?: number;
  onMessageCreated?: (messageId: number) => void;
  replyToMessageId?: number;
  silent?: boolean;
  format?: TelegramMessageFormat;
  keyboard?: InlineButton[][];
  protectedFile?: ProtectedFile | undefined;
}
