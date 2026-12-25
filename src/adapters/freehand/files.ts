import {
  chmod,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { HarnessModel, HarnessSettings } from "../contract.js";

const text = z.string().min(1).optional().catch(undefined);
const settingsSchema = z.object({ model: text, reasoning_effort: text });
const objectSchema = z.record(z.string(), z.unknown());
const modelsSchema = z.object({
  efforts: z
    .record(z.string(), z.record(z.string(), z.string()))
    .optional()
    .catch(undefined),
  models: z.record(
    z.string(),
    z.object({
      display_name: text,
      context_window: z.number().positive().optional().catch(undefined),
      visibility: text,
    }),
  ),
});
type ModelsFile = z.infer<typeof modelsSchema>;

/** Freehand runs in the project folder and reads a relative path from there. */
export function freehandHome(
  env: NodeJS.ProcessEnv,
  directory: string,
  home: string = homedir(),
): string {
  const { FREEHAND_HOME: configured = "" } = env;
  return configured === ""
    ? join(home, ".freehand")
    : resolve(directory, configured);
}

export function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function readObject(
  path: string,
): Promise<Record<string, unknown>> {
  return objectSchema.parse(JSON.parse(await readFile(path, "utf8")));
}

/** Replaces a Freehand file in one step and keeps its permissions. */
export async function replaceObject(
  path: string,
  value: Record<string, unknown>,
): Promise<void> {
  const { mode } = await stat(path);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 1)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    await chmod(temporary, mode & 0o777);
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

/** The model and effort in a Freehand settings or session file. */
export async function readFreehandSettings(
  path: string,
): Promise<HarnessSettings> {
  const raw = await readObject(path).catch((error: unknown) => {
    if (isMissingFile(error)) return {};
    throw error;
  });
  const { model, reasoning_effort: effort } = settingsSchema.parse(raw);
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

const effortDescriptions: Record<string, string> = {
  low: "Fastest, least reasoning",
  medium: "Balanced",
  high: "More reasoning",
  xhigh: "Deep reasoning",
  max: "Deepest reasoning",
};

function modelEfforts(file: ModelsFile, id: string): string[] {
  const listed = Object.values(file.efforts ?? {})
    .flatMap((models) => (models[id] ?? "").split(/\s+/u))
    .filter((effort) => effort in effortDescriptions);
  return listed.length ? [...new Set(listed)] : Object.keys(effortDescriptions);
}

function defaultEffort(efforts: string[], preferred?: string): string {
  return (
    [preferred, "medium"].find(
      (effort) => effort && efforts.includes(effort),
    ) ??
    efforts[0] ??
    "medium"
  );
}

/** The models Freehand saved at its last sign-in or refresh. */
export async function readFreehandModels(
  home: string,
): Promise<HarnessModel[]> {
  const file = modelsSchema.parse(await readObject(join(home, "models.json")));
  const defaults = await readFreehandSettings(join(home, "config.json"));
  return Object.entries(file.models).map(([id, model]) => {
    const efforts = modelEfforts(file, id);
    const size = model.context_window;
    return {
      id,
      model: id,
      displayName: model.display_name ?? id,
      description: size ? `${String(Math.round(size / 1000))}k context` : id,
      hidden: model.visibility === "hide",
      isDefault: id === defaults.model,
      defaultReasoningEffort: defaultEffort(efforts, defaults.effort),
      supportedReasoningEfforts: efforts.map((effort) => ({
        reasoningEffort: effort,
        description: effortDescriptions[effort] ?? effort,
      })),
      serviceTiers: [],
    };
  });
}
