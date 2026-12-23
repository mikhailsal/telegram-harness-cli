import { z } from "zod";

export const idSchema = z.union([z.string(), z.number()]);
export const threadResult = z
  .object({ thread: z.object({ id: z.string() }).loose() })
  .loose();
export const turnResult = z
  .object({ turn: z.object({ id: z.string() }).loose() })
  .loose();
export const contentSchema = z
  .object({ type: z.string(), text: z.string().optional() })
  .loose();
export const itemSchema = z
  .object({
    id: z.string(),
    type: z.string(),
    clientId: z.string().nullish(),
    text: z.string().optional(),
    content: z.array(contentSchema).optional(),
    delivery: z.string().nullish(),
    // request_user_input_async options; the engine validates them itself.
    questions: z.unknown().optional(),
  })
  .loose();
export const turnSchema = z
  .object({
    id: z.string(),
    status: z.string(),
    items: z.array(itemSchema),
    rootTurnId: z.string().nullish(),
    // Set on a failed turn; codexFailure() reads it.
    error: z.unknown().optional(),
  })
  .loose();
export const turnList = z
  .object({ data: z.array(turnSchema), nextCursor: z.string().nullish() })
  .loose();
export const notification = z
  .object({
    method: z.string(),
    id: idSchema.optional(),
    params: z
      .object({
        threadId: z.string(),
        // null on an MCP request that Codex could not tie to a turn.
        turnId: z.string().nullish(),
        turn: turnSchema.optional(),
        item: itemSchema.optional(),
        requestId: idSchema.optional(),
      })
      .loose(),
  })
  .loose();
export type Notification = z.infer<typeof notification>;
export type Item = z.infer<typeof itemSchema>;
export type Turn = z.infer<typeof turnSchema>;

export const commandResult = z
  .object({ exitCode: z.number(), stdout: z.string(), stderr: z.string() })
  .loose();

export const pendingStatus = z.object({
  thread: z.object({
    status: z.discriminatedUnion("type", [
      z.object({
        type: z.literal("active"),
        activeFlags: z.array(
          z.enum(["waitingOnApproval", "waitingOnUserInput"]),
        ),
      }),
      z.object({ type: z.literal("idle") }),
      z.object({ type: z.literal("notLoaded") }),
      z.object({ type: z.literal("systemError") }),
    ]),
  }),
});

export const modelList = z
  .object({
    data: z.array(
      z
        .object({
          id: z.string(),
          model: z.string(),
          displayName: z.string(),
          description: z.string().catch(""),
          hidden: z.boolean(),
          isDefault: z.boolean(),
          defaultReasoningEffort: z.string(),
          supportedReasoningEfforts: z.array(
            z
              .object({
                reasoningEffort: z.string(),
                description: z.string().catch(""),
              })
              .loose(),
          ),
          serviceTiers: z
            .array(
              z
                .object({
                  id: z.string(),
                  name: z.string(),
                  description: z.string().catch(""),
                })
                .loose(),
            )
            .catch([]),
        })
        .loose(),
    ),
    nextCursor: z.string().nullish(),
  })
  .loose();

export const threadSettings = z
  .object({
    thread: z
      .object({
        model: z.string().nullish(),
        reasoningEffort: z.string().nullish(),
      })
      .loose(),
  })
  .loose();

export const turnErrorParams = z
  .object({
    turnId: z.string(),
    willRetry: z.boolean().optional(),
    error: z
      .object({ message: z.string(), codexErrorInfo: z.unknown().optional() })
      .loose(),
  })
  .loose();
