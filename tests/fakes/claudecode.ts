import { readFile } from "node:fs/promises";

export async function processState(pid: number): Promise<string | undefined> {
  try {
    const stat = await readFile(`/proc/${String(pid)}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      error.code !== "ENOENT"
    )
      throw error;
  }
}

export const fakeClaudeExecutable = String.raw`#!/usr/bin/env node
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { appendFileSync, mkdirSync, realpathSync, writeSync } = require("node:fs");
const { join } = require("node:path");
const { createInterface } = require("node:readline");

const args = process.argv.slice(2);
const version = "2.1.337";
const workerVersion = process.env.THC_TEST_CLAUDE_WORKER_VERSION ?? version;
if (args.includes("--version")) {
  console.log(version + " (Claude Code)");
  process.exit(0);
}
if (args.join(" ") === "--setting-sources  auth status") {
  console.log(JSON.stringify({
    loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max"
  }));
  process.exit(0);
}

function flag(name) {
  const index = args.findIndex(arg => arg === name || arg.startsWith(name + "="));
  if (index < 0) return undefined;
  return args[index] === name ? args[index + 1] : args[index].slice(name.length + 1);
}

const resume = flag("--resume");
const session = resume ?? flag("--session-id");
if (!session) throw new Error("The fake requires an explicit session ID");
const permissionMode = flag("--permission-mode") ?? "default";
const configuredTools = flag("--tools");
const tools = configuredTools && configuredTools !== "default"
  ? configuredTools.split(",")
  : ["Bash", "Read", "AskUserQuestion"];
const questionText = "What should Claude do?";
const questions = [{
  question: questionText,
  header: "Next step",
  options: [
    { label: "Build", description: "Build the change" },
    { label: "Review", description: "Review the change" },
  ],
  multiSelect: false,
}];
let pending;
let announced = false;
let lastResult;
let firstResult;
let lateInterrupt;
let resultIndex = 0;

function send(message) {
  writeSync(1, JSON.stringify(message) + "\n");
}

function emit(type, body) {
  send({ type, uuid: randomUUID(), session_id: session, ...body });
}

function recordPrompt(message) {
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  if (!configDir) throw new Error("The fake requires an isolated Claude config directory");
  const cwd = realpathSync(process.cwd());
  const project = join(configDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(project, { recursive: true });
  appendFileSync(join(project, session + ".jsonl"), JSON.stringify({
    ...message,
    sessionId: session,
    parentUuid: null,
    isSidechain: false,
    cwd,
    timestamp: new Date().toISOString(),
  }) + "\n");
}

function result(body) {
  return {
    type: "result",
    uuid: randomUUID(),
    session_id: session,
    subtype: "success",
    is_error: false,
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    stop_reason: "end_turn",
    total_cost_usd: 0,
    usage: {},
    modelUsage: {},
    permission_denials: [],
    user_message_uuid: pending.id,
    user_message_uuids: [pending.id],
    result_index: resultIndex++,
    ...body,
  };
}

function finish(body) {
  lastResult = result(body);
  firstResult ??= lastResult;
  pending = undefined;
  send(lastResult);
}

function answer(extra, overrides) {
  const { input, id } = pending;
  finish({
    result: JSON.stringify({
      resume: Boolean(resume),
      input,
      inputId: id,
      pid: process.pid,
      session,
      tokenPresent: Boolean(process.env.THC_TEST_CLAUDE_TOKEN),
      args,
      ...extra,
    }),
    ...overrides,
  });
}

function announce() {
  if (announced) return;
  announced = true;
  emit("system", {
    subtype: "init",
    claude_code_version: workerVersion,
    cwd: process.cwd(),
    tools,
    permissionMode,
    mcp_servers: [],
    model: "fixture",
    apiKeySource: "none",
    slash_commands: [],
    output_style: "default",
    skills: [],
    plugins: [],
  });
}

function begin(message) {
  recordPrompt(message);
  const content = message.message.content;
  const input = typeof content === "string"
    ? content
    : content.filter(block => block.type === "text").map(block => block.text).join("");
  pending = { id: message.uuid, input };
  announce();
  emit("assistant", {
    parent_tool_use_id: null,
    message: { role: "assistant", content: [{ type: "text", text: "intermediate" }] },
  });
  const action = input.split("\n").at(-1);
  if (lateInterrupt) {
    send({
      type: "control_response",
      response: { subtype: "error", request_id: lateInterrupt, error: "late interrupt response" },
    });
    lateInterrupt = undefined;
  }
  switch (action) {
    case "hold":
    case "late-interrupt":
    case "unresponsive-interrupt":
      return;
    case "tool-process": {
      const tool = spawn(process.execPath, ["-e", [
        'process.on("SIGTERM", () => {});',
        'process.stdout.write("ready");',
        'setTimeout(() => {}, 10000);',
      ].join("\n")], { stdio: ["ignore", "pipe", "ignore"] });
      tool.stdout.once("data", () => answer({ toolPid: tool.pid }));
      return;
    }
    case "auth":
      console.error("provider stderr");
      finish({
        subtype: "error_during_execution",
        is_error: true,
        startup_failure_reason: "org_signin_ended",
        api_error_status: 401,
      });
      return;
    case "crash":
      // The worker can fail without correlating the error result to an input.
      send(result({
        subtype: "error_during_execution",
        is_error: true,
        num_turns: 0,
        user_message_uuid: undefined,
        user_message_uuids: undefined,
        errors: ["worker exited"],
      }));
      process.exit(17);
    case "foreign-result":
      answer({}, { session_id: randomUUID() });
      return;
    case "wrong-input": {
      const id = randomUUID();
      answer({}, { user_message_uuid: id, user_message_uuids: [id] });
      return;
    }
    case "empty-result":
      finish({ result: " " });
      return;
    case "duplicate-result":
      if (firstResult) send(firstResult);
      break;
    case "question":
    case "invalid-question":
    case "padded-question":
      ask(action);
      return;
  }
  answer();
}

function ask(action) {
  const requestId = randomUUID();
  pending.requestId = requestId;
  const question = { ...questions[0] };
  if (action === "invalid-question") question.multiSelect = true;
  if (action === "padded-question") question.question = " " + questionText + " ";
  send({
    type: "control_request",
    request_id: requestId,
    request: {
      subtype: "can_use_tool",
      tool_name: "AskUserQuestion",
      input: { questions: [question] },
      tool_use_id: "toolu_" + requestId,
      requires_user_interaction: true,
    },
  });
}

let initializeCount = 0;
function control(message) {
  const { subtype } = message.request;
  if (subtype === "initialize") initializeCount++;
  if (subtype === "interrupt" && pending?.input.endsWith("unresponsive-interrupt")) return;
  if (subtype === "interrupt" && pending?.input.endsWith("late-interrupt")) {
    lateInterrupt = message.request_id;
    finish({ subtype: "error_during_execution", is_error: true, errors: ["interrupted"] });
    return;
  }
  const response = subtype === "initialize" ? {
    claude_code_version: workerVersion,
    commands: [],
    agents: [],
    models: [],
    output_style: "default",
    available_output_styles: [],
    account: process.env.THC_TEST_CLAUDE_WORKER_AUTH === "api" ||
      (process.env.THC_TEST_CLAUDE_WORKER_AUTH === "warm-api" && initializeCount > 1) ? {
      apiProvider: "firstParty", apiKeySource: "fixture"
    } : {
      apiProvider: "firstParty", subscriptionType: "Claude Max"
    },
  } : subtype === "interrupt" ? { still_queued: [] } : {};
  send({
    type: "control_response",
    response: { subtype: "success", request_id: message.request_id, response },
  });
  if (subtype === "interrupt" && pending) {
    finish({
      subtype: "error_during_execution",
      is_error: true,
      terminal_reason: pending.requestId ? "aborted_tools" : "aborted_streaming",
      errors: ["interrupted"],
    });
  }
}

const lines = createInterface({ input: process.stdin });
(async () => {
  for await (const line of lines) {
    const message = JSON.parse(line);
    if (message.type === "control_request") control(message);
    if (message.type === "user") begin(message);
    if (message.type === "control_response" &&
      pending?.requestId === message.response.request_id) {
      const decision = message.response.response;
      answer({ answers: decision?.updatedInput?.answers, permission: decision?.behavior });
    }
  }
})().catch(() => { process.exitCode = 1; });
`;
