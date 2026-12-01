import type { AdapterEvent } from "../contract.ts";
import { AcpRpcError } from "./transport.ts";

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

export function steerRejected(
  correlationId: string,
  error: unknown,
): Omit<AdapterEvent, "sessionId" | "cursor" | "turnId"> {
  return {
    kind: "steer-rejected",
    correlationId,
    ...(isAuthenticationError(error)
      ? { errorCode: "authenticationRequired" as const }
      : {}),
  };
}
