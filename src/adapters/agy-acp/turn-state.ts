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

export type PromptFailure =
  | { kind: "ignore" | "failed" }
  | {
      kind: "steer-rejected";
      correlationId: string;
      priorOutcome?: TurnOutcome;
    };

export function promptFailure(
  turn: AcpTurnState,
  generation: number,
): PromptFailure {
  if (
    generation !== turn.generation &&
    turn.steering?.generation !== generation
  )
    return { kind: "ignore" };
  const steering = turn.steering;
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
  return { kind: "failed" };
}
