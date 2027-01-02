import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { LineSplitter } from "../../../src/adapters/freehand/events.js";
import { setup } from "./fixture.js";

vi.mock(import("../../../src/adapters/claudecode/scope.js"), () => ({
  scopedClaudeCommand: (_: string, command: string, args: string[]) => ({
    command,
    args,
  }),
  confirmClaudeScope: () => Promise.resolve(),
  claudeScopeExited: () => Promise.resolve(true),
  stopClaudeScope: () => Promise.resolve(),
}));

const signal = new AbortController().signal;

it("lists the saved models with the efforts each one takes", async () => {
  const { open, home } = await setup();
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({ model: "alpha", reasoning_effort: "high" }),
  );
  await writeFile(
    join(home, "models.json"),
    JSON.stringify({
      efforts: { "api.example": { alpha: "low high", gamma: "none low" } },
      models: {
        alpha: {
          display_name: "Alpha",
          context_window: 272_000,
          visibility: "list",
        },
        beta: { visibility: "hide" },
        gamma: { visibility: "list" },
        // Freehand 0.2 adds a public catalog with thousands of such entries.
        catalog: { display_name: "Another service" },
      },
    }),
  );
  const { adapter } = await open();
  const models = await adapter.listModels?.(signal);
  expect(models).toMatchObject([
    {
      id: "alpha",
      displayName: "Alpha",
      description: "272k context",
      hidden: false,
      isDefault: true,
      defaultReasoningEffort: "high",
    },
    { id: "beta", displayName: "beta", hidden: true, isDefault: false },
    { id: "gamma", hidden: false, defaultReasoningEffort: "low" },
    { id: "catalog", hidden: true },
  ]);
  expect(
    models?.map(({ supportedReasoningEfforts }) =>
      supportedReasoningEfforts.map(({ reasoningEffort }) => reasoningEffort),
    ),
  ).toEqual([
    ["low", "high"],
    ["low", "medium", "high", "xhigh", "max"],
    ["low"],
    ["low", "medium", "high", "xhigh", "max"],
  ]);
});

it("asks Freehand for the models when the service marked none", async () => {
  const { open, home } = await setup();
  const { adapter } = await open();
  expect(await adapter.listModels?.(signal)).toMatchObject([
    { id: "fetched", hidden: false, defaultReasoningEffort: "medium" },
    { id: "service/plain", hidden: false },
  ]);
  await writeFile(
    join(home, "models.json"),
    JSON.stringify({
      models: {
        catalog: { display_name: "Another service" },
        fetched: { display_name: "Fetched", context_window: 200_000 },
      },
    }),
  );
  expect(await adapter.listModels?.(signal)).toMatchObject([
    { id: "fetched", displayName: "Fetched", description: "200k context" },
    { id: "service/plain", displayName: "service/plain", hidden: false },
    { id: "catalog", hidden: true },
  ]);
  await writeFile(join(home, "models.json"), "{");
  await expect(adapter.listModels?.(signal)).rejects.toThrow(SyntaxError);
});

it.each([
  ["a gateway", { gateway: { api_base: "http://127.0.0.1:4000/v1" } }, true],
  ["another provider", { provider: "anthropic" }, true],
  ["another address", { api_base: "https://service.example/v1" }, true],
  ["the default address", { api_base: "https://api.openai.com/v1/" }, false],
])(
  "with %s in the settings, asks for the models only when needed",
  async (_, settings, asks) => {
    const { open, home } = await setup();
    await writeFile(join(home, "config.json"), JSON.stringify(settings));
    await writeFile(
      join(home, "models.json"),
      JSON.stringify({ models: { earlier: { visibility: "list" } } }),
    );
    const { adapter } = await open();
    const models = await adapter.listModels?.(signal);
    expect(models?.filter(({ hidden }) => !hidden).map(({ id }) => id)).toEqual(
      asks ? ["fetched", "service/plain"] : ["earlier"],
    );
  },
);

it("keeps the efforts for Vertex AI, which has no list of models", async () => {
  const { open, home } = await setup();
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({ provider: "anthropic", auth: "google" }),
  );
  await writeFile(
    join(home, "models.json"),
    JSON.stringify({
      efforts: { "api.example": { catalog: "low high" } },
      models: { earlier: { visibility: "list" }, catalog: {} },
    }),
  );
  const { adapter } = await open();
  expect(await adapter.listModels?.(signal)).toMatchObject([
    { id: "earlier", hidden: true },
    { id: "catalog", hidden: true, defaultReasoningEffort: "low" },
  ]);
});

it("reports a failure to list the models of a service", async () => {
  const { open, home } = await setup();
  await writeFile(join(home, "no-model-list"), "");
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({ provider: "anthropic" }),
  );
  await writeFile(
    join(home, "models.json"),
    JSON.stringify({ models: { earlier: { visibility: "list" } } }),
  );
  const { adapter } = await open();
  await expect(adapter.listModels?.(signal)).rejects.toThrow("models");
  expect(await adapter.listModels?.(signal, "efforts")).toMatchObject([
    { id: "earlier", hidden: true },
  ]);
  await rm(join(home, "models.json"));
  await expect(adapter.listModels?.(signal, "efforts")).rejects.toThrow(
    "models",
  );
});

it("reports the settings the next turn will use", async () => {
  const { open, home } = await setup();
  const chat = await open();
  expect(await chat.adapter.currentSettings?.(signal)).toEqual({});
  await writeFile(join(home, "config.json"), JSON.stringify({ model: "beta" }));
  expect(await chat.adapter.currentSettings?.(signal)).toEqual({
    model: "beta",
  });
  await chat.turn("first", { effort: "max" });
  expect(await chat.adapter.currentSettings?.(signal)).toEqual({
    model: "alpha",
    effort: "max",
  });
  await chat.turn("without overrides");
  expect(await chat.adapter.currentSettings?.(signal)).toEqual({
    model: "alpha",
    effort: "low",
  });
});

it("splits output only at line feeds and keeps the last partial line", () => {
  const lines: string[] = [];
  const splitter = new LineSplitter((line) => lines.push(line));
  splitter.push("one\u2028still ");
  splitter.push("one\ntwo\nthr");
  splitter.push("ee");
  splitter.end();
  splitter.end();
  expect(lines).toEqual(["one\u2028still one", "two", "three"]);
});
