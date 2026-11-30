import { z } from "zod";
import type { AdapterProgress, TurnOutcome } from "../contract.ts";

const updateEnvelope = z.object({
  sessionId: z.string(),
  update: z.object({ sessionUpdate: z.string() }).loose(),
});
const textContent = z.object({
  content: z.object({ type: z.literal("text"), text: z.string() }),
});
const promptResult = z.object({ stopReason: z.string() });

export type AcpUpdate =
  | { kind: "chunk"; text: string }
  | { kind: "progress"; progress: AdapterProgress }
  | { kind: "settings"; options: unknown };

export function acpUpdate(
  params: unknown,
  sessionId: string,
): AcpUpdate | undefined {
  const envelope = updateEnvelope.safeParse(params);
  if (!envelope.success || envelope.data.sessionId !== sessionId) return;
  const { update } = envelope.data;
  if (update.sessionUpdate === "config_option_update")
    return { kind: "settings", options: update.configOptions };
  if (update.sessionUpdate === "agent_message_chunk") {
    const parsed = textContent.safeParse(update);
    if (parsed.success)
      return { kind: "chunk", text: parsed.data.content.text };
    return;
  }
  return progressUpdate(update);
}

function progressUpdate(
  update: z.infer<typeof updateEnvelope>["update"],
): AcpUpdate | undefined {
  switch (update.sessionUpdate) {
    case "agent_thought_chunk":
    case "plan":
      return { kind: "progress", progress: { kind: "thinking" } };
    case "tool_call": {
      const kind =
        update.kind === "edit"
          ? "file-change"
          : update.kind === "read"
            ? "read"
            : "command";
      return { kind: "progress", progress: { kind } };
    }
    default:
      return;
  }
}

export function acpOutcome(value: unknown): TurnOutcome {
  const result = promptResult.safeParse(value);
  if (!result.success) return "failed";
  switch (result.data.stopReason) {
    case "end_turn":
      return "completed";
    case "cancelled":
      return "interrupted";
    default:
      return "failed";
  }
}
