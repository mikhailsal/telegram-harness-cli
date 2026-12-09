import { z } from "zod";
import type { AdapterEvent } from "../contract.ts";
import {
  checkPoint,
  conversations,
  isUser,
  pointSchema,
  requestMatches,
  transcript,
  type Step,
  type Point,
} from "./transcript.ts";

export const submissionSchema = z.strictObject({
  sessionId: z.uuid(),
  correlationId: z.string().min(1),
  envelope: z.string().min(1),
  before: pointSchema.optional(),
  confirmed: pointSchema.optional(),
  existing: z.array(z.uuid()).optional(),
});
export type Submission = z.infer<typeof submissionSchema>;
export interface Receipt {
  id: string;
  input: Step;
  tail: Step[];
  nextInput: boolean;
}

function receipt(
  id: string,
  rows: Step[],
  sent: Submission,
): Receipt | undefined {
  checkPoint(rows, sent.before);
  const matches = rows.filter((row) => requestMatches(row, sent.envelope));
  if (matches.length > 1)
    throw new Error("Duplicate Antigravity submission in transcript");
  const input = matches[0];
  if (!input || input.step_index <= (sent.before?.index ?? -1)) return;
  const following = rows.filter((row) => row.step_index > input.step_index);
  const next = following.findIndex(isUser);
  return {
    id,
    input,
    tail: next < 0 ? following : following.slice(0, next),
    nextInput: next >= 0,
  };
}

export async function findReceipt(
  root: string,
  sent: Submission,
  bound?: string,
  checkpoint?: Point,
): Promise<Receipt | undefined> {
  const ids = bound
    ? [bound]
    : (await conversations(root)).filter((id) => !sent.existing?.includes(id));
  let found: Receipt | undefined;
  for (const id of ids) {
    const rows = await transcript(root, id);
    if (!rows) continue;
    checkPoint(rows, checkpoint);
    const seen = receipt(id, rows, sent);
    if (!seen) continue;
    if (found)
      throw new Error("Multiple Antigravity conversations echoed a submission");
    found = seen;
  }
  return found;
}

export function inputEvent(sent: Submission, seen: Receipt): AdapterEvent {
  return {
    ...base(sent, "input"),
    text: sent.envelope,
    cursor: `${sent.correlationId}/input/${String(seen.input.step_index)}`,
  };
}
function base(sent: Submission, kind: AdapterEvent["kind"]): AdapterEvent {
  return {
    kind,
    sessionId: sent.sessionId,
    turnId: sent.correlationId,
    correlationId: sent.correlationId,
    cursor: `${sent.correlationId}/${kind}`,
  };
}

export function finishEvents(
  sent: Submission,
  seen: Receipt | undefined,
  idle: boolean,
  dead: boolean,
): AdapterEvent[] {
  const complete = base(sent, "turn-completed");
  if (seen && !seen.nextInput) {
    const tail = seen.tail.at(-1);
    if (tail?.status === "CANCELED" && (idle || dead))
      return [{ ...complete, outcome: "interrupted" }];
    if (tail?.type === "ERROR_MESSAGE" && idle)
      return [{ ...complete, outcome: "failed" }];
    if (
      idle &&
      tail?.type === "PLANNER_RESPONSE" &&
      tail.source === "MODEL" &&
      tail.status === "DONE" &&
      tail.content?.trim() &&
      !tail.tool_calls?.length
    )
      return [{ ...base(sent, "output"), text: tail.content }, complete];
  }
  return dead ? [{ ...complete, outcome: "interrupted" }] : [];
}
