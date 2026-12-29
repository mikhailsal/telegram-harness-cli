import { readFile, realpath } from "node:fs/promises";
import { z } from "zod";
import { conversationId, pointSchema } from "./transcript.ts";

const pane = z.strictObject({
  paneId: z.string().regex(/^%\d+$/u),
  pid: z.string().regex(/^[1-9]\d*$/u),
  executable: z.string().startsWith("/"),
  startTime: z.string().regex(/^\d+$/u),
});
export const descriptorSchema = z.strictObject({
  kind: z.literal("agy-tmux"),
  sessionId: z.uuid(),
  server: z.templateLiteral(["thc-agy-", z.uuid()]),
  cwd: z.string().startsWith("/"),
  pane,
  conversation: conversationId.optional(),
  checkpoint: pointSchema.optional(),
  existing: z.array(conversationId).optional(),
  draft: z
    .strictObject({
      envelope: z.string().min(1),
      phase: z.enum(["paste", "enter"]),
    })
    .optional(),
  replacement: z.enum(["resume", "fresh"]).optional(),
});
export type AgyTmuxDescriptor = z.infer<typeof descriptorSchema>;

export async function guardLaunch(
  saved: AgyTmuxDescriptor,
  expected: string,
): Promise<void> {
  if (saved.pane.executable !== (await realpath(expected)))
    throw new Error("Antigravity executable does not match the saved pane");
  const environ = await readFile(`/proc/${saved.pane.pid}/environ`, "utf8");
  if (!environ.split("\0").includes(`THC_AGY_TMUX_OWNER=${saved.server}`))
    throw new Error("Antigravity pane launch identity changed");
}
