import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const logLimit = 32 * 1024 * 1024;
export const conversationId = z.uuid();
const rowSchema = z.object({
  step_index: z.int().nonnegative(),
  type: z.string(),
  source: z.string(),
  status: z.string(),
  content: z.string().optional(),
  tool_calls: z.array(z.unknown()).optional(),
});
export type Step = z.infer<typeof rowSchema> & { digest: string };
export const pointSchema = z.strictObject({
  index: z.int(),
  digest: z.hash("sha256"),
});
export type Point = z.infer<typeof pointSchema>;

export function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

export function decodeTranscript(text: string): Step[] | undefined {
  if (!text.endsWith("\n")) return;
  const rows: Step[] = [];
  const hash = createHash("sha256");
  try {
    for (const line of text.trimEnd().split("\n")) {
      const row = rowSchema.parse(JSON.parse(line) as unknown);
      if (row.step_index <= (rows.at(-1)?.step_index ?? -1)) return;
      hash.update(line).update("\n");
      rows.push({ ...row, digest: hash.copy().digest("hex") });
    }
    return rows;
  } catch {
    // The native CLI can replace or rewrite this artifact while we read it.
    return;
  }
}

async function snapshot(path: string): Promise<Step[] | undefined> {
  if ((await realpath(path)) !== path)
    throw new Error("Antigravity transcript path changed");
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size > logLimit)
      throw new Error("Antigravity transcript is not a bounded regular file");
    const data = Buffer.alloc(before.size);
    const { bytesRead } = await file.read(data, 0, data.length, 0);
    const after = await lstat(path);
    if (
      bytesRead !== before.size ||
      before.ino !== after.ino ||
      before.dev !== after.dev ||
      before.size !== after.size ||
      before.ctimeMs !== after.ctimeMs
    )
      return;
    return decodeTranscript(data.toString("utf8"));
  } finally {
    await file.close();
  }
}

export async function transcript(
  root: string,
  id: string,
): Promise<Step[] | undefined> {
  const path = join(
    root,
    conversationId.parse(id),
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );
  return snapshot(path).catch((error: unknown) => {
    if (!missing(error)) throw error;
    return undefined;
  });
}

export async function conversations(root: string): Promise<string[]> {
  try {
    return (await readdir(root, { withFileTypes: true }))
      .filter(
        (entry) =>
          entry.isDirectory() && conversationId.safeParse(entry.name).success,
      )
      .map((entry) => entry.name);
  } catch (error) {
    if (!missing(error)) throw error;
    return [];
  }
}

export class TranscriptDivergedError extends Error {}

export function checkPoint(rows: readonly Step[], before?: Point): void {
  if (
    before &&
    rows.find((row) => row.step_index === before.index)?.digest !==
      before.digest
  )
    throw new TranscriptDivergedError(
      "Antigravity transcript history changed; input will not be replayed",
    );
}
export function point(row: Step): Point {
  return { index: row.step_index, digest: row.digest };
}
export function isUser(row: Step): boolean {
  return row.type === "USER_INPUT" && row.source === "USER_EXPLICIT";
}
export function requestMatches(row: Step, envelope: string): boolean {
  const prefix = `<USER_REQUEST>\n${envelope}\n</USER_REQUEST>`;
  return (
    isUser(row) &&
    row.status === "DONE" &&
    (row.content === prefix ||
      row.content?.startsWith(`${prefix}\n<ADDITIONAL_METADATA>\n`) === true)
  );
}
