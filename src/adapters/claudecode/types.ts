import type { UUID } from "node:crypto";
import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import type {
  AdapterEvent,
  AdapterFailureDiagnostics,
  AdapterQuestion,
} from "../contract.js";
import type { ClaudeOwner } from "./process.js";
import type { ClaudePolicy } from "./sdk.js";

export interface ClaudeCodeOptions {
  executable: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  policy: ClaudePolicy;
  supportsVersion(version: string): boolean;
  sessionId?: string;
  beforeSpawn(): Promise<string | undefined>;
  wasHandedOff(sessionId: string): boolean;
  onSpawn(owner: ClaudeOwner): void;
  onHandoff(sessionId: string): void;
}

interface Question {
  id: string;
  input: Record<string, unknown>;
  questions: AdapterQuestion[];
  resolve(result: PermissionResult): void;
}
export interface Turn {
  id: UUID;
  correlationId: string;
  done: Promise<void>;
  settle(): void;
  sent: boolean;
  progress: boolean;
  retiring?: boolean;
  stopping?: Promise<void>;
  question: Question | undefined;
  startupDiagnostic?: AdapterFailureDiagnostics | undefined;
}
export type TurnEvent = Omit<
  AdapterEvent,
  "sessionId" | "turnId" | "correlationId" | "cursor"
>;
