import type { TelegramChannel } from "../channels/index.js";
import type { RuntimeContext } from "./context.js";

/**
 * Answers a tap on a button. Telegram refuses the answer once the tap is too
 * old, for example after a restart. The error must not leave this function: the
 * tap would stay first in the inbox and block every later message for good.
 */
export async function acknowledge(
  ctx: RuntimeContext,
  ...answer: Parameters<TelegramChannel["answerCallback"]>
): Promise<void> {
  try {
    await ctx.channel.answerCallback(...answer);
  } catch {
    ctx.log("callback_ack_failed", { code: "unconfirmed" });
  }
}
