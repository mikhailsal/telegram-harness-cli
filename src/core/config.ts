import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import type { ProtectedFile } from "../channels/index.js";
import { agyModes, codexModes, harnessIds } from "../harnesses/ids.js";

export const tokenSchema = z.union([
  z.strictObject({ file: z.string().min(1) }),
  z.strictObject({ env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/) }),
]);
const seconds = z.number().positive();
const defaultClaudeExecutable = "claude";
const defaultFreehandExecutable = "freehand";
const timezone = z.string().refine((value) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}, "Expected an IANA timezone");

const userIds = z.array(z.number().int().positive()).min(1);

export const configSchema = z.strictObject({
  token: tokenSchema,
  allowlist: userIds.refine(
    (ids) => ids.length <= 1,
    "One bot serves one Telegram user. Keep a single ID",
  ),
  timezone: timezone.default("UTC"),
  status: z.enum(["draft", "message", "off"]).default("draft"),
  mode: z.enum(["queue", "steer"]).default("queue"),
  format: z.enum(["rich", "regular"]).default("rich"),
  mirror_non_tg_input: z.boolean().default(false),
  non_tg_marker: z.string().min(1).max(20).default("🖥"),
  markup: z
    .strictObject({
      tags: z
        .array(z.strictObject({ name: z.string().regex(/^[a-z][a-z0-9-]*$/) }))
        .default([{ name: "internal-note" }]),
    })
    .default({ tags: [{ name: "internal-note" }] }),
  approval_timeout: seconds.nullable().default(null),
  submit_ack_timeout: seconds.default(30),
  stall_timeout: seconds.default(300),
  attach_wait_timeout: seconds.default(120),
  files_keep_days: z.number().int().positive().default(30),
  language: z.enum(["auto", "ru", "en"]).default("auto"),
  update_check: z.boolean().default(true),
  sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]),
  harness: z.enum(harnessIds).default("codex"),
  codex: z
    .strictObject({
      adapter: z.enum(codexModes).default("protocol"),
      daemon_autostart: z.boolean().default(true),
      executable: z.string().min(1).default("codex"),
      home: z.string().min(1).optional(),
      socket: z.string().min(1).optional(),
    })
    .default({
      adapter: "protocol",
      daemon_autostart: true,
      executable: "codex",
    }),
  agy: z
    .strictObject({
      adapter: z.enum(agyModes).default("acp"),
      executable: z.string().min(1).default("agy"),
    })
    .default({ adapter: "acp", executable: "agy" }),
  claudecode: z
    .strictObject({
      executable: z.string().min(1).default(defaultClaudeExecutable),
    })
    .optional(),
  freehand: z
    .strictObject({
      executable: z.string().min(1).default(defaultFreehandExecutable),
    })
    .optional(),
});

export type Config = z.infer<typeof configSchema>;
export type NoticeCredentials = z.infer<typeof noticeSchema>;
// The first user still gets the startup error about a second one.
const noticeSchema = z.object({ token: tokenSchema, allowlist: userIds });

export class ConfigurationError extends Error {
  readonly code = "E_CONFIG";
  readonly issues: { path: string; message: string }[];
  constructor(issues: { path: string; message: string }[]) {
    super(
      issues
        .map((issue) => `${JSON.stringify(issue.path)}: ${issue.message}`)
        .join("; "),
    );
    this.name = "ConfigurationError";
    this.issues = issues;
  }
}

export function parseConfig(input: unknown): Config {
  const result = configSchema.safeParse(input);
  if (result.success) return result.data;
  throw new ConfigurationError(
    result.error.issues.map((issue) => ({
      path: issue.path.join(".") || "config",
      message: issue.message,
    })),
  );
}

export function noticeCredentials(
  input: unknown,
): NoticeCredentials | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    return;
  const values = input as Record<string, unknown>;
  const result = noticeSchema.safeParse({
    token: values.token,
    allowlist: values.allowlist,
  });
  return result.success ? result.data : undefined;
}

export async function readRawConfig(directory: string): Promise<unknown> {
  return JSON.parse(
    await readFile(join(directory, ".thc", "config.json"), "utf8"),
  ) as unknown;
}

export async function loadConfig(directory: string): Promise<Config> {
  return parseConfig(await readRawConfig(directory));
}

export interface BotCredentials {
  token: string;
  protectedFile: ProtectedFile | undefined;
}

async function readTokenFile(path: string): Promise<BotCredentials> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const metadata = await file.stat({ bigint: true });
    if (!metadata.isFile() || (metadata.mode & 0o777n) !== 0o600n) {
      throw new ConfigurationError([
        { path: "token.file", message: "Expected a private 0600 token file" },
      ]);
    }
    return {
      token: validatedToken((await file.readFile("utf8")).trim()),
      protectedFile: {
        path,
        original: { dev: metadata.dev, ino: metadata.ino },
      },
    };
  } finally {
    await file.close();
  }
}

function validatedToken(value: string | undefined): string {
  if (!value || !/^\d+:[A-Za-z0-9_-]+$/.test(value)) {
    throw new ConfigurationError([
      { path: "token", message: "Bot token is missing or invalid" },
    ]);
  }
  return value;
}

export async function resolveCredentials(
  token: Config["token"],
  directory: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<BotCredentials> {
  if ("env" in token)
    return {
      token: validatedToken(environment[token.env]),
      protectedFile: undefined,
    };
  return readTokenFile(
    isAbsolute(token.file) ? token.file : resolve(directory, token.file),
  );
}

export async function resolveToken(
  token: Config["token"],
  directory: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  return (await resolveCredentials(token, directory, environment)).token;
}

export function withoutBotToken(
  token: Config["token"],
  environment: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const name = "env" in token ? token.env : undefined;
  return Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] =>
        entry[0] !== name && entry[1] !== undefined,
    ),
  );
}

export function codexHome(config: Config): string {
  return resolve(
    config.codex.home ?? process.env.CODEX_HOME ?? join(homedir(), ".codex"),
  );
}

export function claudeExecutable(config: Config): string {
  return config.claudecode?.executable ?? defaultClaudeExecutable;
}

function shellWord(value: string): string {
  return /^[\w./-]+$/u.test(value)
    ? value
    : `'${value.replaceAll("'", "'\\''")}'`;
}

export function claudeAuthCommand(config: Config, action: "login" | "status") {
  return `${shellWord(claudeExecutable(config))} auth ${action}`;
}

export function freehandExecutable(config: Config): string {
  return config.freehand?.executable ?? defaultFreehandExecutable;
}

export function freehandLoginCommand(config: Config): string {
  return `${shellWord(freehandExecutable(config))} login`;
}

// THC_TELEGRAM_API_ROOT points every Bot API call at another server, such as the
// local fake of the install test; unset, grammY uses api.telegram.org.
export function telegramApiOptions(env: NodeJS.ProcessEnv = process.env): {
  apiRoot?: string;
} {
  const apiRoot = env.THC_TELEGRAM_API_ROOT;
  return apiRoot ? { apiRoot } : {};
}

export function redact(value: string): string {
  return value
    .split(/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/g)
    .map((part) =>
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(part)
        ? part
        : part
            .replace(/\bbot\d+:[A-Za-z0-9_-]+/g, "bot<redacted>")
            .replace(/\b\d+:[A-Za-z0-9_-]+/g, "<redacted>"),
    )
    .join("");
}
