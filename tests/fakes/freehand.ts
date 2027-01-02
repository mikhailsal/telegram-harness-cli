/**
 * A stand-in for `freehand`. The prompt selects what a turn does, and
 * `compaction-mode` in FREEHAND_HOME what a forced compaction does. With a file
 * `no-model-list` there, `models` fails.
 */
export const fakeFreehandExecutable = String.raw`#!/usr/bin/env node
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const { join } = require("node:path");

const args = process.argv.slice(2);
const home = process.env.FREEHAND_HOME;
if (args[0] === "--version") {
  console.log("freehand 0.1.6");
  process.exit(0);
}
if (args[0] === "models") {
  if (fs.existsSync(join(home, "no-model-list"))) process.exit(1);
  console.log("fetched  (Fetched)\nservice/plain\nA note that is not a model.");
  process.exit(0);
}

const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const send = event => fs.writeSync(1, JSON.stringify(event) + "\n");
const prompt = fs.readFileSync(0, "utf8");
// The bridge puts the time of the message on a line above it.
const task = prompt.split("\n").at(-1);
const resume = flag("--resume");

if (task === "auth" && !resume) {
  send({ type: "result", status: "error", summary: "private account detail" });
  process.exit(2);
}
// Freehand 0.2 names the reason in the result of a run that did not start.
if (task.startsWith("refused-")) {
  send({ type: "result", status: "error", error_code: task.slice(8), summary: "why: " + task });
  process.exit(2);
}
if (task === "missing") {
  console.error("No single session matches '" + resume + "' (see freehand sessions --all).");
  process.exit(2);
}

const id = resume ?? "20261225-100000-" + String(process.pid).padStart(6, "0");
const path = join(home, "sessions", id);
const file = name => join(path, name);
const items = fs.existsSync(file("transcript.json")) ? JSON.parse(fs.readFileSync(file("transcript.json"), "utf8")).items : [];
if (!resume) {
  fs.mkdirSync(path, { recursive: true });
  fs.writeFileSync(file("config.json"), JSON.stringify({ model: "alpha", reasoning_effort: "low" }), { mode: 0o640 });
}
const config = JSON.parse(fs.readFileSync(file("config.json"), "utf8"));
const save = size => {
  items.push({ type: "message", id: "x".repeat(200000), content: "x".repeat(size) });
  fs.writeFileSync(file("transcript.json"), JSON.stringify({ items }));
};
const finish = (status, summary, code = 0) => {
  send({ type: "result", status, summary, session: id });
  process.exit(code);
};
const reply = extra => finish(resume ? "replied" : "done", JSON.stringify({
  prompt, args, id, resumed: Boolean(resume),
  token: process.env.THC_TEST_FREEHAND_TOKEN ?? null, ...extra
}));

if (task !== "no-session") send({ type: "session", schema: task === "new-schema" ? 2 : 1, id, path, version: "0.1.6", resumed: Boolean(resume) });

function hold(mode) {
  const tool = spawn("sleep", ["60"], { stdio: "ignore" });
  process.on("SIGINT", () => {
    if (mode === "stubborn") return;
    if (mode !== "leaky") tool.kill("SIGKILL");
    process.exit(130);
  });
  setInterval(() => undefined, 1000);
  send({ type: "tool_start", name: "bash", args: { command: "sleep " + String(tool.pid) } });
}

function busy() {
  console.error("Traceback (most recent call last):\nfreehand.runtime.agent.SessionBusy: session " + id + " is already running in another Freehand process");
  process.exit(1);
}

function compact() {
  fs.writeFileSync(join(home, "compaction-args.json"), JSON.stringify(args));
  const modeFile = join(home, "compaction-mode");
  const mode = fs.existsSync(modeFile) ? fs.readFileSync(modeFile, "utf8") : "ok";
  if (mode === "hold") return hold();
  if (mode === "busy") return busy();
  if (mode !== "none") send({ type: "compaction_start", tokens_before: 30000, reason: "threshold" });
  if (mode === "ok") send({ type: "compaction", tokens_before: 30000, estimated_tokens_after: 9000 });
  if (mode === "restored") {
    send({ type: "compaction", tokens_before: 30000, estimated_tokens_after: 9000 });
    finish("error", "The service rejected the compacted conversation. Restored the original.", 1);
  }
  if (mode === "failed") send({ type: "compaction_failed", error: "the summary request failed" });
  finish("replied", "OK");
}

if (config.compaction?.threshold_tokens === 1) compact();
else if (task === "hold") { save(10); hold(); }
else if (task === "stubborn" || task === "leaky") { save(10); hold(task); }
else if (task === "crash") { save(10); process.kill(process.pid, "SIGKILL"); }
else if (task.startsWith("leave-")) {
  const tool = spawn("sleep", ["60"], { stdio: "ignore" });
  send({ type: "tool_start", name: "bash", args: { command: "sleep " + String(tool.pid) } });
  if (task === "leave-interrupted") finish("interrupted", "", 130);
  if (task === "leave-error") finish("error", "The service failed", 1);
  process.kill(process.pid, "SIGKILL");
} else if (task === "busy") busy();
else if (task === "server") {
  save(10);
  const server = spawn("sleep", ["60"], { stdio: ["ignore", "inherit", "inherit"] });
  reply({ server: server.pid });
} else if (task === "auth") finish("error", "private account detail", 2);
else if (task === "limit") finish("stopped_usage_limit", "The usage limit resets at 18:00", 1);
else if (task === "traceback") {
  console.error("Traceback (most recent call last):\nValueError: broken settings");
  process.exit(1);
} else {
  save(task === "long" ? 100000 : 10);
  console.log("a line that is not an event");
  send({ type: "reasoning", delta: "Thinking" });
  send({ type: "text", delta: "Interim text" });
  send({ type: "context_edit", tokens_before: 96000, tokens_after_est: 31000 });
  send({ type: "tool_start", name: "bash", args: { command: "npm test" } });
  send({ type: "tool_end", name: "bash", result: "ok" });
  reply({ separator: "\u2028" });
}
`;
