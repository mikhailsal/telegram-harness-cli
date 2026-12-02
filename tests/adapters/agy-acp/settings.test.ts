import { expect, it } from "vitest";
import { AcpSettings } from "../../../src/adapters/agy-acp/settings.ts";

const configOptions = {
  configOptions: [
    {
      id: "model",
      currentValue: "gemini-4-neon",
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
      ],
    },
    {
      id: "thought_level",
      currentValue: "high",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    },
    {
      id: "mode",
      currentValue: "default",
      options: [{ value: "default", name: "Default" }],
    },
  ],
};

it("reads model and thought-level options and current values", () => {
  const settings = new AcpSettings();
  settings.update(configOptions.configOptions);
  expect(settings.current()).toEqual({
    model: "gemini-4-neon",
    effort: "high",
  });
  expect(settings.models().map((model) => model.id)).toEqual([
    "gemini-4-neon",
    "gemini-3.8-flash",
  ]);
  expect(settings.models()[0]?.isDefault).toBe(true);
  expect(settings.models()[0]?.supportedReasoningEfforts).toEqual([
    { reasoningEffort: "low", description: "Low" },
    { reasoningEffort: "high", description: "High" },
  ]);
});

it("applies changed values in model then effort order and consumes echoed options", async () => {
  const settings = new AcpSettings();
  settings.update(configOptions.configOptions);
  const calls: string[] = [];
  let currentOptions = configOptions.configOptions;
  await settings.configure(
    { model: "gemini-3.8-flash", effort: "low" },
    (id, value) => {
      calls.push(`${id}=${value}`);
      currentOptions = currentOptions.map((option) =>
        option.id === id ? { ...option, currentValue: value } : option,
      );
      return Promise.resolve({ configOptions: currentOptions });
    },
  );
  expect(calls).toEqual(["model=gemini-3.8-flash", "thought_level=low"]);
  expect(settings.current()).toEqual({
    model: "gemini-3.8-flash",
    effort: "low",
  });
});

it("ignores malformed updates and does not apply absent settings", async () => {
  const settings = new AcpSettings();
  settings.update(configOptions.configOptions);
  settings.update("bad");
  expect(settings.current()).toEqual({
    model: "gemini-4-neon",
    effort: "high",
  });
  let called = false;
  await settings.configure(undefined, () => {
    called = true;
    return Promise.resolve({});
  });
  expect(called).toBe(false);
});

it("keeps an acknowledged change when the agent returns no option list", async () => {
  const settings = new AcpSettings();
  settings.update(configOptions.configOptions);
  await settings.configure({ effort: "low" }, () => Promise.resolve({}));
  expect(settings.current()?.effort).toBe("low");
});

it("only configures auto mode when the agent advertised the option", async () => {
  const settings = new AcpSettings();
  settings.update(configOptions.configOptions);
  const calls: string[] = [];
  await settings.configureMode("auto", (id, value) => {
    calls.push(`${id}=${value}`);
    return Promise.resolve({});
  });
  expect(calls).toEqual(["mode=auto"]);
  const unavailable = new AcpSettings();
  await unavailable.configureMode("auto", () => {
    throw new Error("must not configure an unadvertised mode");
  });
});

it("can reset an advertised auto session mode to default", async () => {
  const settings = new AcpSettings();
  settings.update(
    configOptions.configOptions.map((option) =>
      option.id === "mode" ? { ...option, currentValue: "auto" } : option,
    ),
  );
  const calls: string[] = [];
  await settings.configureMode("default", (id, value) => {
    calls.push(`${id}=${value}`);
    return Promise.resolve({});
  });
  expect(calls).toEqual(["mode=default"]);
});
