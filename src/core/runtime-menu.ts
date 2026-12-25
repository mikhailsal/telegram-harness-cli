import { catalog, withAgent } from "../channels/index.js";
import { harnessDefinition } from "../harnesses/registry.js";
import { menuCommands } from "../harnesses/telegram.js";
import type { RuntimeContext } from "./context.js";

export async function registerMenus(ctx: RuntimeContext): Promise<void> {
  const { displayName, telegram } = harnessDefinition(ctx.config);
  const commands = telegram.menu ?? menuCommands;
  try {
    for (const scope of [undefined, { type: "all_private_chats" }] as const)
      for (const language of [undefined, "en", "ru"] as const) {
        const text = catalog[language ?? "en"];
        const signal = AbortSignal.any([
          ctx.signal,
          AbortSignal.timeout(30000),
        ]);
        await ctx.channel.bot.api.setMyCommands(
          commands.map((command) => ({
            command,
            description: withAgent(text[command], displayName),
          })),
          {
            ...(scope ? { scope } : {}),
            ...(language ? { language_code: language } : {}),
          },
          signal as unknown as Parameters<
            typeof ctx.channel.bot.api.setMyCommands
          >[2],
        );
      }
  } catch {
    if (!ctx.signal.aborted) ctx.log("telegram.menu-failed");
  }
}
