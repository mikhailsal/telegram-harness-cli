import { afterEach, vi } from "vitest";
import {
  TelegramChannel,
  type ProtectedFile,
} from "../../src/channels/index.js";
import { Delivery } from "../../src/core/delivery.js";
import { parseConfig } from "../../src/core/config.js";
import type { RuntimeContext } from "../../src/core/context.js";
import { openStore, type Turn } from "../../src/store/index.js";

const stores: ReturnType<typeof openStore>[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});
function transport() {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const failures: { code: number; after?: number; description?: string }[] = [];
  const fetcher: typeof fetch = (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const method = url.split("/").at(-1) ?? "";
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};
    calls.push({ method, body });
    const failure = failures.shift();
    if (failure?.code)
      return Promise.resolve(
        Response.json({
          ok: false,
          error_code: failure.code,
          description: failure.description ?? "failure",
          parameters: { retry_after: failure.after },
        }),
      );
    return Promise.resolve(
      Response.json({
        ok: true,
        result: {
          message_id: calls.length,
          date: 1,
          chat: { id: 1, type: "private" },
        },
      }),
    );
  };
  return { calls, failures, fetcher };
}
function activeTurn(
  store: ReturnType<typeof openStore>,
  id: string,
  source: Turn["source"],
  createdAt: string,
  sessionId: string | null,
): Turn {
  store.createTurn({ id, entityId: "e", source, createdAt });
  store.transitionTurn(id, "queued", "active", { sessionId });
  const value = store.getTurn(id);
  if (!value) throw new Error("missing turn");
  return value;
}
export function setup(directory = "/tmp", protectedFile?: ProtectedFile) {
  const store = openStore(":memory:");
  stores.push(store);
  const { calls, failures, fetcher } = transport();
  let clock = new Date("2026-10-31T12:00:00.000Z");
  store.putEntity({
    id: "e",
    directory,
    botId: "bot",
    createdAt: clock.toISOString(),
  });
  const log = vi.fn();
  const channel = new TelegramChannel({
    token: "123:abc",
    allowedUserIds: [1],
    fetch: fetcher,
  });
  const ctx = {
    store,
    channel,
    directory,
    protectedFile,
    get sessionId() {
      return store.getCursor("active-session") ?? "";
    },
    config: parseConfig({
      token: protectedFile ? { file: protectedFile.path } : { env: "TOKEN" },
      allowlist: [1],
      sandbox: "read-only",
      language: "en",
    }),
    now: () => clock,
    log,
  } as unknown as RuntimeContext;
  const delivery = new Delivery(ctx);
  return {
    store,
    calls,
    failures,
    delivery,
    turn: (
      id: string,
      source: Turn["source"] = "telegram",
      sessionId: string | null = null,
    ) => activeTurn(store, id, source, clock.toISOString(), sessionId),
    log,
    advance: (ms: number) => {
      clock = new Date(clock.getTime() + ms);
    },
  };
}
