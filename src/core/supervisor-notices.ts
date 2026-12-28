import { catalog, transientIntent } from "../channels/index.js";
import { harnessDefinition } from "../harnesses/registry.js";
import type { RuntimeContext } from "./context.js";
import { stopped } from "./runtime-util.js";

function recipient({ store, config }: RuntimeContext) {
  return {
    strings: catalog[store.getCursor("language") === "ru" ? "ru" : "en"],
    chat: store.getCursor("chat-id") ?? String(config.allowlist[0]),
  };
}

export async function noticeSessionLost(
  ctx: RuntimeContext,
  prior: string,
): Promise<void> {
  const { strings, chat } = recipient(ctx);
  await ctx.transient
    .send(
      transientIntent(`session-replaced/${prior}`, "command", chat, ctx.now()),
      strings.agySessionLost,
    )
    .catch(() => undefined);
}

function connectionMessage(
  ctx: RuntimeContext,
  error: Error,
): string | undefined {
  const { strings } = recipient(ctx);
  const harness = harnessDefinition(ctx.config);
  if (!/login|auth/i.test(error.message))
    return harness.serviceDown(error, ctx.config) ? strings.down : undefined;
  const login = harness.loginCommand?.(ctx.config);
  return login ? `${harness.displayName}: ${login}` : strings.loginNeeded;
}

/** Tells the owner about a lost connection that only they can repair. */
export async function noticeConnection(
  ctx: RuntimeContext,
  error: unknown,
): Promise<void> {
  if (!(error instanceof Error) || stopped(ctx.signal)) return;
  const { strings, chat } = recipient(ctx);
  const blocked = harnessDefinition(ctx.config).blocked?.(error, strings);
  const message = blocked ?? connectionMessage(ctx, error);
  if (!message) return;
  await ctx.notice
    .show(blocked ? "startup/blocked" : "startup/startup", chat, message)
    .catch(() => undefined);
}
