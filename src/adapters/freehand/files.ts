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
const settingsSchema = z.object({
  model: text,
  reasoning_effort: text,
  provider: text,
  auth: text,
  api_base: text,
  gateway: z.unknown().optional(),
});
const openAi = "https://api.openai.com/v1";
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

async function readSettings(path: string) {
  const raw = await readObject(path).catch((error: unknown) => {
    if (isMissingFile(error)) return {};
    throw error;
  });
  return settingsSchema.parse(raw);
}

/** Where the models of new sessions are listed: in the saved file for the
 * service Freehand uses without settings (OpenAI, usually with a ChatGPT
 * sign-in), nowhere for Vertex AI, and for others only the service knows. */
export async function freehandModelSource(
  home: string,
): Promise<"saved" | "service" | "none"> {
  const settings = await readSettings(join(home, "config.json"));
  if (settings.gateway) return "service";
  if (settings.auth === "google") return "none";
  const { provider = "openai-responses", api_base: base = openAi } = settings;
  const standard =
    provider === "openai-responses" && base.replace(/\/+$/u, "") === openAi;
  return standard ? "saved" : "service";
}

/** The model and effort in a Freehand settings or session file. */
export async function readFreehandSettings(
  path: string,
): Promise<HarnessSettings> {
  const { model, reasoning_effort: effort } = await readSettings(path);
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

const effortDescriptions: Record<string, string> = {
  low: "Fastest, least reasoning",
  medium: "Balanced",
  high: "More reasoning",
  xhigh: "Deep reasoning",
  max: "Deepest reasoning",
};

/** The levels of every model. The catalog has hundreds of services with
 * thousands of models, so it is read once and not for each model. */
function listedEfforts(file: ModelsFile): Map<string, Set<string>> {
  const listed = new Map<string, Set<string>>();
  for (const models of Object.values(file.efforts ?? {}))
    for (const [id, levels] of Object.entries(models))
      for (const effort of levels.split(/\s+/u))
        if (effort in effortDescriptions)
          listed.set(id, (listed.get(id) ?? new Set()).add(effort));
  return listed;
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

async function readModelsFile(home: string): Promise<ModelsFile> {
  try {
    return modelsSchema.parse(await readObject(join(home, "models.json")));
  } catch (error) {
    if (isMissingFile(error)) return { models: {} };
    throw error;
  }
}

/** The models Freehand saved. Most of them may come from a public catalog, which
 * it adds for prices: only a service marks a model as "list". The marks stay when
 * the service changes, so `offered` names the models of the current one. */
export async function readFreehandModels(
  home: string,
  offered?: ReadonlySet<string>,
): Promise<HarnessModel[]> {
  const file = await readModelsFile(home);
  const defaults = await readFreehandSettings(join(home, "config.json"));
  const listed = listedEfforts(file);
  const added = Array.from(
    offered ?? [],
    (id) => [id, file.models[id] ?? {}] as const,
  );
  const models = new Map([...added, ...Object.entries(file.models)]);
  return [...models].map(([id, model]) => {
    const efforts = [...(listed.get(id) ?? Object.keys(effortDescriptions))];
    const size = model.context_window;
    return {
      id,
      model: id,
      displayName: model.display_name ?? id,
      description: size ? `${String(Math.round(size / 1000))}k context` : id,
      hidden: offered ? !offered.has(id) : model.visibility !== "list",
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
