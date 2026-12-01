#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

type Id = string | number;
interface Message {
  jsonrpc?: string;
  id?: Id;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
}
interface Frame {
  dir: "out" | "in";
  msg: Message;
}

const [, , command, telemetry, fixture, scenario] = process.argv;
assert.equal(command, "acp");
assert.equal(telemetry, "--disable-telemetry");
assert.equal(process.env.THC_ACP_TEST_BOT_TOKEN, undefined);
assert.equal(process.env.THC_ACP_TEST_PRESERVED, "yes");
if (process.env.THC_ACP_TEST_HOME)
  assert.equal(process.env.HOME, process.env.THC_ACP_TEST_HOME);
assert.ok(fixture);

function transcripts(path: string): Frame[][] {
  const groups: Frame[][] = [];
  const rows = readFileSync(path, "utf8").trim().split("\n");
  for (const raw of rows) {
    const row = JSON.parse(raw) as Partial<Frame>;
    if (!row.msg || !row.dir) continue;
    if (row.dir === "out" && row.msg.method === "initialize") groups.push([]);
    groups.at(-1)?.push({ dir: row.dir, msg: row.msg });
  }
  return groups;
}

function framesFor(path: string, mode: string | undefined): Frame[] {
  const groups = transcripts(path);
  const resuming = mode === "resume" || mode === "wrong-session";
  const frames = groups[mode === "load" ? 2 : resuming ? 1 : 0];
  assert.ok(frames);
  if (mode !== "load") return frames;
  const loadIndex = frames.findIndex(
    ({ msg }) => msg.method === "session/load",
  );
  const load = frames[loadIndex];
  assert.ok(load);
  return [
    ...frames.slice(0, loadIndex),
    { dir: "out", msg: { ...load.msg, method: "session/resume" } },
    {
      dir: "in",
      msg: { id: 2, error: { code: -32601, message: "Method not found" } },
    },
    ...frames.slice(loadIndex),
  ];
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const client = lines[Symbol.asyncIterator]();
const ids = new Map<Id, Id>();

if (
  scenario === "prompt-auth" ||
  scenario === "late-rejected-steer" ||
  scenario === "stale-permission" ||
  scenario === "model-reject" ||
  scenario === "original-failed-steer" ||
  scenario === "late-steer-auth" ||
  scenario === "touched-steer-auth" ||
  scenario === "repeat-steer-auth" ||
  scenario === "auth-while-steering" ||
  scenario === "auth-touched"
) {
  let firstPrompt: Id | undefined;
  let steerCount = 0;
  let permissionId: Id | undefined;
  for await (const line of lines) {
    const message = JSON.parse(line) as Message;
    if (message.method === "initialize") {
      send(message.id, { protocolVersion: 1 });
      continue;
    }
    if (message.method === "session/new") {
      send(message.id, {
        sessionId: "scripted",
        configOptions:
          scenario === "model-reject"
            ? [
                {
                  id: "model",
                  currentValue: "available",
                  options: [{ value: "available", name: "Available" }],
                },
              ]
            : [],
      });
      continue;
    }
    if (
      scenario === "model-reject" &&
      message.method === "session/set_config_option"
    ) {
      fail(message.id, -32602, "Unknown model ID: removed");
      continue;
    }
    if (message.method !== "session/prompt") {
      if (message.id === permissionId) {
        assert.deepEqual(message.result, { outcome: { outcome: "cancelled" } });
        continue;
      }
      continue;
    }
    if (!firstPrompt) {
      firstPrompt = message.id;
      if (scenario === "prompt-auth") {
        fail(message.id, -32000, "Authentication required");
      } else if (scenario === "auth-touched") {
        update({
          sessionId: "scripted",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "partial" },
          },
        });
        fail(message.id, -32000, "Authentication required");
      } else if (scenario === "stale-permission") {
        permissionId = "permission";
        request(permissionId, "session/request_permission", {
          sessionId: "scripted",
          toolCall: { name: "write_file", kind: "edit", title: "Write" },
          options: [
            { optionId: "allow", kind: "allow_once" },
            { optionId: "deny", kind: "reject_once" },
          ],
        });
      } else if (scenario === "late-steer-auth") {
        update({
          sessionId: "scripted",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "original answer" },
          },
        });
        update({ sessionId: "scripted", update: { sessionUpdate: "plan" } });
      }
      continue;
    }
    if (scenario === "repeat-steer-auth") {
      steerCount++;
      if (steerCount === 1) {
        update({
          sessionId: "scripted",
          update: { sessionUpdate: "tool_call", kind: "edit" },
        });
        fail(message.id, -32600, "Steering prompt failed");
      } else fail(message.id, -32000, "Authentication required");
      continue;
    }
    if (scenario === "auth-while-steering") {
      fail(firstPrompt, -32000, "Authentication required");
      fail(message.id, -32600, "No active turn to steer");
      continue;
    }
    if (scenario === "original-failed-steer")
      fail(firstPrompt, -32600, "Original prompt failed");
    else send(firstPrompt, { stopReason: "end_turn" });
    if (scenario === "touched-steer-auth") {
      update({
        sessionId: "scripted",
        update: { sessionUpdate: "tool_call", kind: "edit" },
      });
    }
    if (scenario === "late-steer-auth" || scenario === "touched-steer-auth") {
      fail(message.id, -32000, "Authentication required");
      continue;
    }
    if (scenario === "late-rejected-steer")
      queueMicrotask(() => {
        fail(message.id, -32600, "No active turn to steer");
      });
    else send(message.id, { stopReason: "end_turn" });
  }
  process.exit(0);
}

if (scenario === "rejected-steer") {
  let prompts = 0;
  let firstPromptId: Id | undefined;
  for await (const line of lines) {
    const message = JSON.parse(line) as Message;
    if (message.method === "initialize") {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: { protocolVersion: 1 },
        }) + "\n",
      );
      continue;
    }
    if (message.method === "session/new") {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            sessionId: "rejected-steer-session",
            configOptions: [
              { id: "mode", currentValue: "default", options: [] },
            ],
          },
        }) + "\n",
      );
      continue;
    }
    if (message.method === "session/set_config_option") {
      assert.ok(message.params);
      assert.equal(message.params.configId, "mode");
      assert.equal(message.params.value, "auto");
      process.stdout.write(
        JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }) + "\n",
      );
      continue;
    }
    if (message.method === "session/prompt") {
      prompts += 1;
      if (prompts === 1) firstPromptId = message.id;
      if (prompts === 2) {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32600, message: "No active turn to steer" },
          }) + "\n",
        );
        process.stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: firstPromptId,
            result: { stopReason: "end_turn" },
          }) + "\n",
        );
      }
    }
  }
  process.exit(0);
}

function send(id: Id | undefined, result: unknown): void {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}

function fail(id: Id | undefined, code: number, message: string): void {
  process.stdout.write(
    JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n",
  );
}

function request(
  id: Id,
  method: string,
  params: Record<string, unknown>,
): void {
  process.stdout.write(
    JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
  );
}

function update(params: Record<string, unknown>): void {
  process.stdout.write(
    JSON.stringify({ jsonrpc: "2.0", method: "session/update", params }) + "\n",
  );
}

function replay(frame: Message): void {
  const id =
    frame.id !== undefined && !frame.method ? ids.get(frame.id) : frame.id;
  if (frame.id !== undefined && id === undefined) return;
  if (scenario === "wrong-session" && frame.id === 2 && !frame.method) {
    process.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "other" } }) +
        "\n",
    );
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame, id }) + "\n");
}

function checkRequest(expected: Message, actual: Message): void {
  assert.equal(actual.jsonrpc, "2.0");
  assert.equal(actual.method, expected.method);
  if (expected.method === undefined) {
    assert.equal(actual.id, expected.id);
    // The recording sent both fields; this replay answers by button.
    const answer =
      scenario === "button"
        ? { action: "accept", content: { q1: "2" } }
        : expected.result;
    assert.deepEqual(actual.result, answer);
    return;
  }
  if (expected.id !== undefined) {
    assert.ok(actual.id !== undefined);
    ids.set(expected.id, actual.id);
  }
  if (expected.method === "initialize") {
    assert.equal(actual.params?.protocolVersion, 1);
    assert.deepEqual(
      actual.params.clientCapabilities,
      expected.params?.clientCapabilities,
    );
  }
  if (expected.method.startsWith("session/"))
    assert.equal(actual.params?.sessionId, expected.params?.sessionId);
}

for (const frame of framesFor(fixture, scenario)) {
  if (frame.dir === "in") {
    replay(frame.msg);
    continue;
  }
  // Session config is exercised in separate settings tests.
  if (frame.msg.method === "session/set_config_option") continue;
  const next = await client.next();
  if (next.done) break;
  const message = JSON.parse(next.value) as Message;
  checkRequest(frame.msg, message);
  if (scenario === "auth" && message.method === "session/new") {
    replay({
      id: 2,
      error: { code: -32000, message: "Authentication required" },
    });
    break;
  }
  if (scenario === "crash" && frame.msg.method === "session/prompt")
    process.exit(9);
}
for await (const line of lines) {
  const message = JSON.parse(line) as Message;
  const result = message.result;
  // agy 1.5.20 auto-closes permissions after session/cancel. A client may
  // still send its best-effort cancelled response after that close.
  if (
    typeof result === "object" &&
    result !== null &&
    "outcome" in result &&
    typeof result.outcome === "object" &&
    result.outcome !== null &&
    "outcome" in result.outcome &&
    result.outcome.outcome === "cancelled"
  )
    continue;
  assert.fail(`Unexpected ACP client frame: ${line}`);
}
