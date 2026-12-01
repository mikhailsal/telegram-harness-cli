import { randomUUID } from "node:crypto";
import type { AdapterEvent } from "../contract.ts";
import { AcpRpcError } from "./transport.ts";

export function authenticationNotice(
  sessionId: string,
  kind: "submit-auth-required" | "error",
  correlationId?: string,
): AdapterEvent {
  return {
    kind,
    sessionId,
    cursor: `authentication/${randomUUID()}`,
    ...(correlationId === undefined ? {} : { correlationId }),
    errorCode: "authenticationRequired",
  };
}

export function isAuthenticationError(error: unknown): error is AcpRpcError {
  return (
    error instanceof AcpRpcError &&
    error.code === -32000 &&
    /authentication required/iu.test(error.message)
  );
}

export function isModelNotFound(error: unknown): error is AcpRpcError {
  return (
    error instanceof AcpRpcError &&
    error.code === -32602 &&
    error.message.startsWith("Unknown model ID:")
  );
}
