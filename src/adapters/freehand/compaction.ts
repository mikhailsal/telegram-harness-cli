import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { isMissingFile, readObject, replaceObject } from "./files.js";

// Freehand has no command that compacts a session without the terminal UI. It
// compacts by itself at a threshold, so for one run the threshold is one token.
const forced = { enabled: true, threshold_tokens: 1 };
/** Freehand always keeps about this many recent tokens as they are. */
const keptTokens = 20_000;
const unsent = new Set([
  "id",
  "signature",
  "encrypted_content",
  "thought_signature",
]);
const images = new Set<unknown>(["image", "input_image", "image_url"]);

/** The setting to put back; `original` is absent when there was none. The record
 * stays after it was put back: a terminal with the same conversation open may
 * have read the forced value and can still write it again. */
export const forcedCompactionSchema = z.strictObject({
  path: z.string().min(1),
  original: z.unknown().optional(),
  restored: z.literal(true).optional(),
});
export type ForcedCompaction = z.infer<typeof forcedCompactionSchema>;

/** `remember` runs before the file changes, so a crash cannot lose it. */
export async function forceCompaction(
  session: string,
  remember: (saved: ForcedCompaction) => void,
): Promise<void> {
  const path = join(session, "config.json");
  const config = await readObject(path);
  remember({
    path,
    ...("compaction" in config ? { original: config.compaction } : {}),
  });
  await replaceObject(path, { ...config, compaction: forced });
}

export async function restoreCompaction(
  saved: ForcedCompaction,
): Promise<void> {
  try {
    const { compaction, ...config } = await readObject(saved.path);
    // Someone has changed the setting since: theirs stays.
    if (!isDeepStrictEqual(compaction, forced)) return;
    await replaceObject(saved.path, {
      ...config,
      ...(saved.original === undefined ? {} : { compaction: saved.original }),
    });
  } catch (error) {
    // The session was deleted or its file is damaged, so Freehand cannot use it
    // either. Other conversations must not wait for it.
    const damaged = error instanceof SyntaxError || error instanceof z.ZodError;
    if (!damaged && !isMissingFile(error)) throw error;
  }
}

// Freehand's own estimate: four characters per token, 4800 for an image.
function characters(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (Array.isArray(value))
    return value.reduce<number>((sum, item) => sum + characters(item), 0);
  if (typeof value !== "object" || value === null) return 0;
  if ("type" in value && images.has(value.type)) return 4800;
  return Object.entries(value).reduce(
    (sum, [key, item]) => sum + (unsent.has(key) ? 0 : characters(item)),
    0,
  );
}

/** Whether the session has anything older than the part Freehand keeps. */
export async function canCompact(session: string): Promise<boolean> {
  try {
    const saved: unknown = JSON.parse(
      await readFile(join(session, "transcript.json"), "utf8"),
    );
    return characters(saved) / 4 > keptTokens;
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}
