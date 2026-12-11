import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { composer, idle, pasted } from "../../../src/adapters/agy-tmux/pane.ts";
import {
  findReceipt,
  finishEvents,
  type Submission,
} from "../../../src/adapters/agy-tmux/submission.ts";
import {
  conversations,
  decodeTranscript,
  point,
  requestMatches,
  transcript,
} from "../../../src/adapters/agy-tmux/transcript.ts";

const fixtures = new URL("../../fixtures/agy-tmux/", import.meta.url);
const records = await readFile(
  new URL("transcript-full.jsonl", fixtures),
  "utf8",
);
const frames = (await readFile(new URL("pane-frames.jsonl", fixtures), "utf8"))
  .trimEnd()
  .split("\n")
  .map((line) => JSON.parse(line) as { pane: string });
const conversation = "36ef532a-553a-437d-8911-f8aa0298082b";
const unrelated = "6911c0d2-e67f-4d83-9b62-d850ed303078";
const sessionId = "967fdddb-0763-4ea3-9bfb-cbad454e408c";
function sample(index: number): string {
  const steps = decodeTranscript(records);
  const content = steps?.[index]?.content;
  const body = /^<USER_REQUEST>\n(?<body>[\s\S]+?)\n<\/USER_REQUEST>/u.exec(
    content ?? "",
  )?.groups?.body;
  if (!body) throw new Error("Expected captured request body");
  return body;
}
const sent: Submission = {
  sessionId,
  correlationId: "owned-turn",
  envelope: sample(2),
};
let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "thc-agy-transcript-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
async function save(id: string, length: number, text = records): Promise<void> {
  const path = join(
    root,
    id,
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    `${text.trimEnd().split("\n").slice(0, length).join("\n")}\n`,
  );
}

it("guards captured composer frames without reading the answer from the screen", () => {
  const [draft, busy, empty] = frames.map((frame) => frame.pane);
  expect(pasted(draft ?? "", sent.envelope)).toBe(true);
  expect(pasted(draft ?? "", sent.envelope.replace("6;", "9;"))).toBe(false);
  expect(composer(busy ?? "")?.hint).toBe("esc to cancel");
  expect(idle(busy ?? "")).toBe(false);
  expect(idle(empty ?? "")).toBe(true);
  expect(idle("? for shortcuts      auto · Gemini 4 Neon · high\n")).toBe(
    false,
  );
});

it("accepts minimal readiness and paste frames without treating an unknown footer as idle", () => {
  const [draft, busy] = frames.map((frame) => frame.pane);
  const rule = "─".repeat(160);
  const minimal = [rule, ">", rule, "? for shortcuts"].join("\n");
  expect(idle(minimal)).toBe(true);
  expect(idle(minimal.replace("? for shortcuts", "esc to cancel"))).toBe(false);
  expect(composer(busy?.replace(/ +auto · [^\n]+/u, "") ?? "")?.hint).toBe(
    "esc to cancel",
  );
  expect(
    idle(minimal.replace("? for shortcuts", "Waiting for confirmation")),
  ).toBe(false);
  expect(idle(minimal.replace("? for shortcuts", ""))).toBe(false);
  expect(idle(minimal.replace(">", "> unsubmitted draft"))).toBe(false);
  const pastedFrame = draft?.replace(/ +auto · [^\n]+/u, "") ?? "";
  expect(pasted(pastedFrame, sent.envelope)).toBe(true);
  expect(pasted(pastedFrame, sent.envelope + " extra text")).toBe(false);
  expect(
    pasted(pastedFrame + "\nWaiting for confirmation", sent.envelope),
  ).toBe(false);
});

it("binds the exact wrapped request and ignores progress and manual input", async () => {
  await save(unrelated, 8, records.replaceAll("owned00002", "notours02"));
  await save(conversation, 4);
  const busy = await findReceipt(root, sent);
  expect(busy?.id).toBe(conversation);
  expect(finishEvents(sent, busy, true, false)).toEqual([]);
  await save(conversation, 6);
  const complete = await findReceipt(root, sent, conversation);
  expect(finishEvents(sent, complete, false, false)).toEqual([]);
  expect(finishEvents(sent, complete, true, false)).toMatchObject([
    {
      kind: "output",
      text: "THC-FINAL-owned00002",
      correlationId: "owned-turn",
    },
    { kind: "turn-completed" },
  ]);
  await save(conversation, 8);
  expect(
    finishEvents(
      sent,
      await findReceipt(root, sent, conversation),
      true,
      false,
    ),
  ).toEqual([]);
});

it("rejects ambiguous, modified and partial histories rather than replaying them", async () => {
  await save(conversation, 6);
  const [first] = decodeTranscript(records) ?? [];
  if (!first) throw new Error("Missing first record");
  expect(requestMatches(first, sample(0).slice(0, 24))).toBe(false);
  await save(unrelated, 6);
  await expect(findReceipt(root, sent)).rejects.toThrow("Multiple");
  expect(
    (await findReceipt(root, { ...sent, existing: [unrelated] }))?.id,
  ).toBe(conversation);
  await save(
    conversation,
    6,
    records.replace("THC-FINAL-owned00001", "rewritten"),
  );
  await expect(
    findReceipt(root, { ...sent, before: point(first) }, conversation),
  ).rejects.toThrow("history changed");
  expect(decodeTranscript(records.slice(0, -2))).toBeUndefined();
  expect(decodeTranscript(records + records)).toBeUndefined();
});

it("treats an interrupted owned command as interrupted without delivering its progress", async () => {
  const interrupted = { ...sent, envelope: sample(8) };
  await save(conversation, 11);
  const seen = await findReceipt(root, interrupted, conversation);
  expect(finishEvents(interrupted, seen, false, true)).toMatchObject([
    { kind: "turn-completed", outcome: "interrupted" },
  ]);
});

it("does not open a transcript symlink to a different conversation", async () => {
  await save(conversation, 6);
  await symlink(join(root, conversation), join(root, unrelated));
  await expect(transcript(root, unrelated)).rejects.toThrow("path changed");
});

it("treats a missing history as absent, never opens an aliased artifact and rejects a malformed record", async () => {
  const nonexistent = join(root, "missing");
  await expect(conversations(nonexistent)).resolves.toEqual([]);
  await expect(transcript(root, conversation)).resolves.toBeUndefined();
  expect(decodeTranscript('{"missing":true}\n')).toBeUndefined();
  await save(conversation, 6);
  const file = join(
    root,
    conversation,
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );
  await link(file, join(root, "alias"));
  await expect(transcript(root, conversation)).rejects.toThrow(
    "bounded regular file",
  );
});

it("refuses duplicate echoes inside one conversation and reports native errors on idle", async () => {
  const rows = records.trimEnd().split("\n");
  const last = rows[2]?.replace('"step_index":2', '"step_index":3');
  await save(conversation, 4, [...rows.slice(0, 3), last].join("\n"));
  await expect(findReceipt(root, sent, conversation)).rejects.toThrow(
    "Duplicate Antigravity submission",
  );
  await save(
    conversation,
    4,
    [
      ...rows.slice(0, 3),
      JSON.stringify({
        step_index: 3,
        type: "ERROR_MESSAGE",
        source: "SYSTEM",
        status: "DONE",
      }),
    ].join("\n"),
  );
  expect(
    finishEvents(
      sent,
      await findReceipt(root, sent, conversation),
      true,
      false,
    ),
  ).toMatchObject([{ kind: "turn-completed", outcome: "failed" }]);
});
