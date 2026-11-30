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
  assert.fail(`Unexpected ACP client frame: ${line}`);
}
