import { z } from "zod";
import type { HarnessModel, HarnessSettings } from "../contract.ts";
import { isModelNotFound } from "./auth.ts";

const configOptions = z.array(
  z.object({
    id: z.string(),
    currentValue: z.string(),
    options: z.array(
      z.object({
        value: z.string(),
        name: z.string(),
        description: z.string().optional(),
      }),
    ),
  }),
);
const optionResponse = z.object({ configOptions });
type Option = z.infer<typeof configOptions>[number];

export class AcpSettings {
  private options: Option[] = [];

  update(value: unknown): void {
    const parsed = configOptions.safeParse(value);
    if (parsed.success) this.options = parsed.data;
  }

  private option(id: string): Option | undefined {
    return this.options.find((option) => option.id === id);
  }

  models(): HarnessModel[] {
    const model = this.option("model");
    const effort = this.option("thought_level");
    const efforts = (effort?.options ?? []).map((option) => ({
      reasoningEffort: option.value,
      description: option.description ?? option.name,
    }));
    return (model?.options ?? []).map((option) => ({
      id: option.value,
      model: option.value,
      displayName: option.name,
      description: option.description ?? "",
      hidden: false,
      isDefault: option.value === model?.currentValue,
      defaultReasoningEffort: effort?.currentValue ?? "",
      supportedReasoningEfforts: efforts,
      serviceTiers: [],
    }));
  }

  current(): HarnessSettings | undefined {
    const model = this.option("model")?.currentValue;
    const effort = this.option("thought_level")?.currentValue;
    if (model === undefined && effort === undefined) return;
    return {
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
    };
  }

  async configure(
    settings: HarnessSettings | undefined,
    setOption: (configId: string, value: string) => Promise<unknown>,
  ): Promise<void> {
    await this.set("model", settings?.model, setOption);
    await this.set("thought_level", settings?.effort, setOption);
  }

  configureMode(
    mode: "auto" | "default",
    setOption: (configId: string, value: string) => Promise<unknown>,
  ): Promise<void> {
    return this.set("mode", mode, setOption);
  }

  private async set(
    id: string,
    value: string | undefined,
    setOption: (configId: string, value: string) => Promise<unknown>,
  ): Promise<void> {
    const current = this.option(id);
    if (!current || value === undefined || value === current.currentValue)
      return;
    const response = optionResponse.safeParse(await setOption(id, value));
    if (response.success) this.options = response.data.configOptions;
    else if (this.option(id) === current) current.currentValue = value;
  }
}

export async function configureInitialMode(
  settings: AcpSettings,
  mode: "auto" | "default" | undefined,
  setOption: (configId: string, value: string) => Promise<unknown>,
): Promise<void> {
  if (mode) await settings.configureMode(mode, setOption);
}

export function listedModels(
  signal: AbortSignal,
  settings: AcpSettings,
): HarnessModel[] {
  signal.throwIfAborted();
  return settings.models();
}

export function listedSettings(
  signal: AbortSignal,
  settings: AcpSettings,
): HarnessSettings | undefined {
  signal.throwIfAborted();
  return settings.current();
}

export async function configureForSubmit(
  settings: AcpSettings,
  desired: HarnessSettings | undefined,
  setOption: (configId: string, value: string) => Promise<unknown>,
): Promise<boolean> {
  try {
    await settings.configure(desired, setOption);
    return true;
  } catch (error) {
    if (isModelNotFound(error)) return false;
    throw error;
  }
}
