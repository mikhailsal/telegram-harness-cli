import { z } from "zod";

/** The version of the `freehand -p --json` events this adapter reads. */
export const supportedEventSchema = 1;

const bare = <const T extends string>(type: T) =>
  z.object({ type: z.literal(type) });
const eventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("session"),
    schema: z.number(),
    id: z.string().min(1),
    path: z.string().min(1),
  }),
  bare("model_call"),
  bare("text"),
  bare("reasoning"),
  z.object({
    type: z.literal("tool_start"),
    name: z.string(),
    args: z.object({ command: z.string() }).optional().catch(undefined),
  }),
  bare("compaction_start"),
  bare("compaction"),
  z.object({
    type: z.literal("compaction_failed"),
    error: z.string().catch(""),
  }),
  z.object({
    type: z.literal("result"),
    status: z.string(),
    summary: z.string().nullish().catch(undefined),
    /** Why the run did not start. Freehand 0.1 never sends it. */
    error_code: z.string().optional().catch(undefined),
  }),
]);
export type FreehandEvent = z.infer<typeof eventSchema>;
export type FreehandResult = Extract<FreehandEvent, { type: "result" }>;

/** Freehand adds event types between releases, and a wrapper may print its own
 * lines, so anything unknown is skipped. */
export function parseFreehandEvent(line: string): FreehandEvent | undefined {
  try {
    return eventSchema.safeParse(JSON.parse(line)).data;
  } catch {
    return undefined;
  }
}

/** Splits a stream into lines at "\n" only. `readline` also splits at U+2028,
 * which Freehand prints unescaped inside JSON strings. */
export class LineSplitter {
  private rest = "";
  private readonly receive: (line: string) => void;
  constructor(receive: (line: string) => void) {
    this.receive = receive;
  }
  push(chunk: string): void {
    const lines = (this.rest + chunk).split("\n");
    this.rest = lines.pop() ?? "";
    for (const line of lines) this.receive(line);
  }
  end(): void {
    const last = this.rest;
    this.rest = "";
    if (last) this.receive(last);
  }
}
