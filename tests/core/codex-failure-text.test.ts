import { expect, it } from "vitest";
import { renderOutgoing } from "../../src/channels/render.ts";
import { parseConfig } from "../../src/core/config.js";
import type { RuntimeContext } from "../../src/core/context.js";
import { completionText } from "../../src/core/results.js";
import type { Turn } from "../../src/store/index.js";

const limit =
  "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 27th, 2026 12:56 AM.";

function text(failure: string | undefined, language = "en"): string {
  const cursors = new Map([
    ["language", language],
    ["turn-output/turn", "partial answer"],
  ]);
  const ctx = {
    config: parseConfig({
      token: { env: "TOKEN" },
      allowlist: [1],
      sandbox: "read-only",
    }),
    store: { getCursor: (key: string) => cursors.get(key) },
  } as unknown as RuntimeContext;
  return completionText(
    ctx,
    { id: "turn", source: "telegram" } as Turn,
    {
      kind: "turn-completed",
      sessionId: "s",
      cursor: "1",
      outcome: "failed",
      ...(failure === undefined ? {} : { failure }),
    },
    "failed",
  );
}

it("sends the exact Codex error in the owner's language", () => {
  expect(text(limit)).toBe(`⚠️ Task failed. Codex error:\n\n${limit}`);
  expect(text(limit, "ru")).toBe(
    `⚠️ Задача не завершилась. Ошибка Codex:\n\n${limit}`,
  );
});
it("points to doctor only when Codex gave no reason", () => {
  expect(text(undefined)).toBe("⚠️ Task failed. Details: thc doctor");
});
it.each([
  "unexpected status 503: <html><b>busy</b></html>",
  "bad `model_name` in [file](./secret.txt)",
  "<internal-note>quota</internal-note>",
  "first line\n- second line",
  "a fence\n```\ninside",
])("keeps markup in an error literal: %s", (failure) => {
  for (const format of ["rich", "regular"] as const) {
    const { chunks, visibleText } = renderOutgoing(
      text(failure),
      ["internal-note"],
      "/workspace",
      format,
    );
    expect(visibleText).toContain(failure);
    expect(chunks.every((chunk) => chunk.kind === "message")).toBe(true);
  }
});
