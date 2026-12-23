import type { AdapterEvent } from "./contract.ts";

const maxLength = 2000;

function field(value: object, name: string): string {
  const text = (value as Record<string, unknown>)[name];
  return typeof text === "string" ? text.trim() : "";
}

// The error Codex attaches to a failed turn, in its own words. The app server
// writes `additionalDetails`, a rollout file `additional_details`.
export function codexFailure(error: unknown): Pick<AdapterEvent, "failure"> {
  if (typeof error !== "object" || error === null) return {};
  const message = field(error, "message");
  const details =
    field(error, "additionalDetails") || field(error, "additional_details");
  const text = message.includes(details)
    ? message
    : [message, details].filter(Boolean).join("\n");
  if (!text) return {};
  return {
    failure:
      text.length > maxLength ? `${text.slice(0, maxLength).trimEnd()}…` : text,
  };
}
