import type { AdapterInput, TurnOutcome } from "../contract.ts";
import { randomUUID } from "node:crypto";

export interface AcpSteering {
  generation: number;
  input: AdapterInput;
  priorOutcome: TurnOutcome | undefined;
}

export interface AcpActiveTurn extends AcpTurnState {
  id: string;
  correlationId: string;
  chunks: string[];
  cursor: number;
  cancelling: boolean;
  touched: Set<number>;
}

export function ensureNewInput(
  submitted: ReadonlySet<string>,
  correlationId: string,
): void {
  if (submitted.has(correlationId))
    throw new Error("Correlation ID already submitted");
}

export function newAcpTurn(correlationId: string): AcpActiveTurn {
  return {
    id: randomUUID(),
    correlationId,
    chunks: [],
    generation: 0,
    cursor: 0,
    cancelling: false,
    touched: new Set(),
    steering: undefined,
  };
}

export interface AcpTurnState {
  generation: number;
  steering: AcpSteering | undefined;
}

export type PromptResult =
  | { kind: "ignore" | "wait" }
  | {
      kind: "finish";
      outcome: TurnOutcome;
      acceptedInput?: AdapterInput;
      cancelBefore?: number;
    };

export function promptResult(
  turn: AcpTurnState,
  generation: number,
  outcome: TurnOutcome,
): PromptResult {
  if (generation < turn.generation) return { kind: "ignore" };
  const steering = turn.steering;
  if (generation === turn.generation && steering) {
    steering.priorOutcome = outcome;
    return { kind: "wait" };
  }
  if (steering?.generation === generation) {
    turn.generation = generation;
    turn.steering = undefined;
    return {
      kind: "finish",
      outcome,
      acceptedInput: steering.input,
      cancelBefore: generation - 1,
    };
  }
  return { kind: "finish", outcome };
}

export interface RejectedAcpSteer {
  kind: "steer-rejected";
  correlationId: string;
  priorOutcome?: TurnOutcome;
}

export type PromptFailure =
  { kind: "failed"; correlationId: string } | RejectedAcpSteer;

export function promptFailure(
  turn: AcpActiveTurn,
  generation: number,
  auth: boolean,
): PromptFailure | undefined {
  if (
    generation !== turn.generation &&
    turn.steering?.generation !== generation
  )
    return;
  const steering = turn.steering;
  if (generation === turn.generation && steering && !auth) {
    steering.priorOutcome = "failed";
    return;
  }
  if (steering?.generation === generation) {
    turn.steering = undefined;
    return {
      kind: "steer-rejected",
      correlationId: steering.input.correlationId,
      ...(steering.priorOutcome === undefined
        ? {}
        : { priorOutcome: steering.priorOutcome }),
    };
  }
  return { kind: "failed", correlationId: turn.correlationId };
}
