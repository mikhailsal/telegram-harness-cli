import { z } from "zod";
import type { AdapterFailureDiagnostics } from "../contract.js";
import { ClaudeProcessCleanupError } from "./process.js";

type ClaudeFailureCode =
  | "authenticationRequired"
  | "sessionNotFound"
  | "versionMismatch"
  | "processCleanupFailed"
  | "invalidResult"
  | "processFailed";
export interface ClaudeFailure {
  errorCode: ClaudeFailureCode;
  diagnostics?: AdapterFailureDiagnostics;
}
export type ClaudeResult = { text: string } | ClaudeFailure;

export class ClaudeVersionMismatchError extends Error {}

export function claudeWorkerFailure(
  error: unknown,
  fallback: ClaudeFailure,
): ClaudeFailure;
export function claudeWorkerFailure(error: unknown): ClaudeFailure | undefined;
export function claudeWorkerFailure(
  error: unknown,
  fallback?: ClaudeFailure,
): ClaudeFailure | undefined {
  if (error instanceof ClaudeVersionMismatchError)
    return { errorCode: "versionMismatch" };
  if (error instanceof ClaudeProcessCleanupError)
    return { errorCode: "processCleanupFailed" };
  return fallback;
}

const sdkSubtype = z.enum([
  "success",
  "error_during_execution",
  "error_max_turns",
  "error_max_budget_usd",
  "error_max_structured_output_retries",
]);
const startupReason = z.enum([
  "org_pin_api_key_conflict",
  "provider_not_allowed",
  "org_verify_failed",
  "org_pin_mismatch",
  "managed_settings_invalid",
  "remote_settings_required_unavailable",
  "gateway_signin_required",
  "gateway_access_denied",
  "proxy_invalid",
  "temp_dir_unusable",
  "cwd_unavailable",
  "shell_tool_missing",
  "session_held_by_background",
  "worktree_resume_refused",
  "worktree_unverified",
  "cli_version_too_old",
  "bypass_root",
  "org_config_required_unavailable",
  "org_config_refused",
  "sandbox_required_unavailable",
  "initialize_not_first",
  "config_file_invalid",
  "managed_settings_not_delivered",
  "initialize_fields_not_delivered",
  "sideload_flags_disabled",
  "resume_target_not_found",
  "consumer_terms_review_in_terminal",
  "consumer_terms_accept_on_web",
  "org_signin_ended",
]);
const apiStatus = z.number().int().min(100).max(599);

const resultSchema = z.object({
  session_id: z.string(),
  subtype: z.string(),
  is_error: z.boolean(),
  result: z.string().optional(),
  api_error: z.string().nullish(),
  api_error_status: z.number().nullish(),
  startup_failure_reason: z.string().optional(),
  user_message_uuid: z.string().optional(),
  user_message_uuids: z.array(z.string()).optional(),
  num_turns: z.number().optional(),
  result_index: z.number().int().nonnegative().optional(),
});

function knownStartupFailure(result: ClaudeResult): ClaudeFailure | undefined {
  if ("text" in result) return;
  if (
    result.errorCode === "sessionNotFound" ||
    result.errorCode === "authenticationRequired"
  )
    return result;
}

export function parseClaudeResult(message: unknown) {
  const parsed = resultSchema.safeParse(message);
  if (!parsed.success) return;
  const frame = parsed.data;
  const ids =
    frame.user_message_uuids ??
    (frame.user_message_uuid ? [frame.user_message_uuid] : []);
  const result = resultValue(frame);
  const startupFailure = knownStartupFailure(result);
  const orphaned =
    !ids.length && !startupFailure && frame.is_error && frame.num_turns === 0;
  return {
    sessionId: frame.session_id,
    ids,
    sequence: frame.result_index,
    startupFailure,
    orphaned,
    diagnostics: "errorCode" in result ? result.diagnostics : undefined,
    result,
  };
}

export function ignoreClaudeResult(
  frame: NonNullable<ReturnType<typeof parseClaudeResult>>,
  sessionId: string,
  turnId: string,
  last: { id: string; sequence: number },
): boolean {
  if (frame.orphaned) return true;
  return (
    frame.sessionId === sessionId &&
    !frame.ids.includes(turnId) &&
    (frame.ids.includes(last.id) ||
      (frame.sequence ?? Infinity) <= last.sequence)
  );
}

function failureCode(frame: z.infer<typeof resultSchema>): ClaudeFailureCode {
  if (!frame.is_error && frame.subtype === "success") return "invalidResult";
  if (frame.startup_failure_reason === "resume_target_not_found")
    return "sessionNotFound";
  if (
    frame.api_error_status === 401 ||
    frame.api_error === "no_credential" ||
    frame.api_error === "authentication_failed" ||
    /^not logged in\b/iu.test(frame.result ?? "")
  )
    return "authenticationRequired";
  return "processFailed";
}

function resultValue(frame: z.infer<typeof resultSchema>): ClaudeResult {
  if (!frame.is_error && frame.subtype === "success" && frame.result?.trim())
    return { text: frame.result };
  return {
    errorCode: failureCode(frame),
    diagnostics: {
      stage: "result",
      sdkSubtype: sdkSubtype.safeParse(frame.subtype).data,
      startupReason: startupReason.safeParse(frame.startup_failure_reason).data,
      apiStatus: apiStatus.safeParse(frame.api_error_status).data,
    },
  };
}
