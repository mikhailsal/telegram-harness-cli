import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { type AgyTmuxOptions } from "../../../src/adapters/agy-tmux/index.ts";
import * as identity from "../../../src/adapters/agy-tmux/identity.ts";
import * as paneProcess from "../../../src/adapters/pane-process.ts";
import type { Submission } from "../../../src/adapters/agy-tmux/submission.ts";
import { TmuxRunner } from "../../../src/adapters/tmux-runner.ts";

export const conversation = "36ef532a-553a-437d-8911-f8aa0298082b";
export const native = "/native/agy";
export const pane = {
  paneId: "%0",
  pid: "145",
  startTime: "999",
  executable: native,
};
const border = "─".repeat(120);
export function frame(hint: string, draft = ""): string {
  const lines = draft.split("\n");
  const [first, ...rest] = lines;
  const suffix = `${hint}      auto · Gemini 4 Neon · high`;
  return [
    border,
    first ? `> ${first}` : ">",
    ...rest.map((line) => `  ${line}`),
    border,
    suffix,
    "",
  ].join("\n");
}
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "thc-agy-tmux-adapter-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

type FixtureOutcome = "input" | "answer" | "canceled";
const results = {
  input: [],
  answer: [
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      content: "verified answer",
    },
  ],
  canceled: [
    { step_index: 1, type: "GENERIC", source: "MODEL", status: "CANCELED" },
  ],
};
export function transcriptPath(id = conversation): string {
  return join(root, id, ".system_generated", "logs", "transcript_full.jsonl");
}
async function writeTranscript(
  saved: Submission | undefined,
  status: FixtureOutcome,
  id: string,
): Promise<void> {
  if (!saved)
    throw new Error("Submission was not made durable before native input");
  const path = transcriptPath(id);
  await mkdir(dirname(path), { recursive: true });
  const input = {
    step_index: 0,
    type: "USER_INPUT",
    source: "USER_EXPLICIT",
    status: "DONE",
    content: `<USER_REQUEST>\n${saved.envelope}\n</USER_REQUEST>`,
  };
  await writeFile(
    path,
    [input, ...results[status]].map((step) => JSON.stringify(step)).join("\n") +
      "\n",
  );
}

function makeOptions(
  saveSubmission: AgyTmuxOptions["saveSubmission"],
): AgyTmuxOptions {
  return {
    cwd: root,
    executable: native,
    root,
    env: { HOME: root },
    ackMs: 250,
    pollMs: 1,
    saveDescriptor: vi.fn(),
    saveSubmission,
  };
}
export function fakePane() {
  let transcriptId = conversation;
  let currentScreen = frame("? for shortcuts");
  let saved: Submission | undefined;
  const start = vi.spyOn(TmuxRunner.prototype, "start").mockResolvedValue(pane);
  const currentProcess = vi
    .spyOn(paneProcess, "liveProcess")
    .mockResolvedValue(true);
  vi.spyOn(identity, "guardLaunch").mockResolvedValue();
  vi.spyOn(TmuxRunner.prototype, "guardWorkspace").mockResolvedValue();
  const run = vi.spyOn(TmuxRunner.prototype, "run").mockResolvedValue("");
  vi.spyOn(TmuxRunner.prototype, "capture").mockImplementation(() =>
    Promise.resolve(currentScreen),
  );
  const paste = vi
    .spyOn(TmuxRunner.prototype, "paste")
    .mockImplementation((_pane, draft) => {
      expect(saved?.envelope).toBe(draft);
      currentScreen = frame("", draft);
      return Promise.resolve();
    });
  const options = makeOptions((submission) => {
    saved = submission;
  });
  const write = (status: FixtureOutcome) =>
    writeTranscript(saved, status, transcriptId);
  const key = vi
    .spyOn(TmuxRunner.prototype, "key")
    .mockImplementation(async () => {
      currentScreen = frame("esc to cancel");
      await write("input");
    });
  return {
    options,
    start,
    key,
    paste,
    currentProcess,
    run,
    write,
    screen: (next: string) => {
      currentScreen = next;
    },
    saved: () => saved,
    useConversation: (id: string) => {
      transcriptId = id;
    },
  };
}
