import { redact } from "../core/config.js";

export function redactSecrets(value: string, env: NodeJS.ProcessEnv): string {
  let safe = redact(value).replace(
    /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)|(?:https?:\/\/[^\s]*)?\b(?:bot)?\d+:[A-Za-z0-9_-]+/g,
    (_match, timestamp: string | undefined) => timestamp ?? "<redacted>",
  );
  for (const candidate of Object.values(env)) {
    if (candidate && /^\d+:[A-Za-z0-9_-]+$/.test(candidate))
      safe = safe.replaceAll(candidate, "<redacted>");
  }
  return safe;
}
