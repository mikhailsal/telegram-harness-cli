import { join } from "node:path";
import { loadConfig } from "../core/config.js";
import { Store } from "../store/index.js";
import { doctor } from "./admin.js";
import type { Arguments } from "./arguments.js";
import type { CliDependencies } from "./context.js";
import { CliError } from "./errors.js";
import { reportCliPath } from "./init-options.js";

export type FirstAnswerResult =
  | { status: "ready"; seconds: number }
  | {
      status: "timeout";
      timeout_seconds: number;
      doctor: Awaited<ReturnType<typeof doctor>>;
    };

export function initOutput(
  deps: CliDependencies,
  json: boolean,
  text: string,
): void {
  (json ? deps.stderr : deps.stdout)(text);
}

function newlyStartedBridgeRequired(): CliError {
  return new CliError(
    "E_USAGE",
    "--require-first-answer needs a newly started bridge",
    "thc stop && thc init --require-first-answer",
    2,
  );
}

export function reportExistingBridge(
  args: Arguments,
  deps: CliDependencies,
  directory: string,
): void {
  if (args.flags.has("require-first-answer"))
    throw newlyStartedBridgeRequired();
  const json = args.flags.has("json");
  initOutput(
    deps,
    json,
    `Already initialized and running: ${directory}. Configuration edits take effect after thc stop and thc init.\n`,
  );
  if (json)
    deps.stdout(
      `${JSON.stringify({ result: { initialized: false, first_answer: { status: "already_running" } } })}\n`,
    );
}

export function reportFirstAnswer(
  args: Arguments,
  deps: CliDependencies,
  directory: string,
  version: string,
  firstAnswer: FirstAnswerResult | undefined,
): void {
  const result = {
    initialized: true,
    directory,
    version,
    first_answer: firstAnswer ?? {
      status: "not_applicable",
      reason: args.flags.has("no-start") ? "no_start" : "not_required",
    },
  };
  if (
    args.flags.has("require-first-answer") &&
    firstAnswer?.status !== "ready"
  ) {
    const error = firstAnswer
      ? new CliError(
          "E_FIRST_ANSWER_TIMEOUT",
          "No first bot answer arrived within 120 seconds; installation succeeded",
          "thc doctor",
          6,
          { timeout_seconds: "120" },
        )
      : newlyStartedBridgeRequired();
    error.info.side_effects = "installation_completed";
    error.result = firstAnswer
      ? result
      : { ...result, first_answer: { status: "already_running" } };
    throw error;
  }
  if (args.flags.has("json")) deps.stdout(`${JSON.stringify({ result })}\n`);
  else reportCliPath(deps);
}

export async function waitForFirstAnswer(
  directory: string,
  config: Awaited<ReturnType<typeof loadConfig>>,
  start: string,
  deps: CliDependencies,
  json: boolean,
): Promise<FirstAnswerResult> {
  const startMs = Date.parse(start);
  const deadline = startMs + 120000;
  initOutput(deps, json, "Bridge started. Send a message to the bot.\n");
  while (deps.now() < deadline) {
    const store = new Store(join(directory, ".thc", "store.db"), true);
    let delivered: string | undefined;
    try {
      delivered = store.getCursor("first-delivery-at");
    } finally {
      store.close();
    }
    if (delivered && Date.parse(delivered) >= startMs) {
      const seconds = Math.round((Date.parse(delivered) - startMs) / 1000);
      initOutput(
        deps,
        json,
        `Working: first answer in ${String(seconds)} s.\n`,
      );
      return { status: "ready", seconds };
    }
    await deps.sleep(500);
  }
  const checks = await doctor(directory, config, deps);
  initOutput(
    deps,
    json,
    `No first answer within 120 s. Installation succeeded. Doctor: ${JSON.stringify(checks)}\n`,
  );
  return { status: "timeout", timeout_seconds: 120, doctor: checks };
}
