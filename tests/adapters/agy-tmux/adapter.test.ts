import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  AgyTmuxAdapter,
  type AgyTmuxOptions,
} from "../../../src/adapters/agy-tmux/index.ts";
import * as identity from "../../../src/adapters/agy-tmux/identity.ts";
import type { Submission } from "../../../src/adapters/agy-tmux/submission.ts";
import { TmuxRunner } from "../../../src/adapters/tmux-runner.ts";

const conversation = "36ef532a-553a-437d-8911-f8aa0298082b";
const native = "/native/agy";
const pane = { paneId: "%0", pid: "145", startTime: "999", executable: native };
const border = "─".repeat(120);
function frame(hint: string, draft = ""): string {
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

function fakePane() {
  let currentScreen = frame("? for shortcuts");
  let saved: Submission | undefined;
  const start = vi.spyOn(TmuxRunner.prototype, "start").mockResolvedValue(pane);
  const currentProcess = vi
    .spyOn(identity, "liveProcess")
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
  const options: AgyTmuxOptions = {
    cwd: root,
    executable: native,
    root,
    env: { HOME: root },
    ackMs: 250,
    pollMs: 1,
    saveDescriptor: vi.fn(),
    saveSubmission: (submission) => {
      saved = submission;
    },
  };
  const path = join(
    root,
    conversation,
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );
  async function write(status: "input" | "answer" | "canceled"): Promise<void> {
    if (!saved)
      throw new Error("Submission was not made durable before native input");
    await mkdir(dirname(path), { recursive: true });
    const input = {
      step_index: 0,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      status: "DONE",
      content: `<USER_REQUEST>\n${saved.envelope}\n</USER_REQUEST>`,
    };
    const result =
      status === "answer"
        ? [
            {
              step_index: 1,
              type: "PLANNER_RESPONSE",
              source: "MODEL",
              status: "DONE",
              content: "verified answer",
            },
          ]
        : status === "canceled"
          ? [
              {
                step_index: 1,
                type: "GENERIC",
                source: "MODEL",
                status: "CANCELED",
              },
            ]
          : [];
    await writeFile(
      path,
      [input, ...result].map((step) => JSON.stringify(step)).join("\n") + "\n",
    );
  }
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
  };
}

it("reattaches to a live pane, waits for final stability and delivers the persisted answer after another restart", async () => {
  const fixture = fakePane();
  const first = new AgyTmuxAdapter(fixture.options);
  const { id } = await first.newSession();
  expect(
    await first.submit({ correlationId: "initial", text: "hello\nworld" }),
  ).toEqual({ turnId: "initial" });
  expect(first.snapshot()).toMatchObject({ sessionId: id, conversation });
  expect(fixture.key).toHaveBeenCalledExactlyOnceWith(pane, "Enter");
  expect(fixture.start).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      argv: [native, "--mode", "auto"],
      ignoreUserConfig: true,
    }),
  );
  await first.close();
  const resumed = new AgyTmuxAdapter(
    fixture.options,
    first.snapshot(),
    fixture.saved(),
  );
  expect(await resumed.reconcile()).toMatchObject([
    { kind: "input", correlationId: "initial" },
  ]);
  await fixture.write("answer");
  expect(await resumed.reconcile()).toEqual([]);
  fixture.screen(frame("? for shortcuts"));
  expect(await resumed.reconcile()).toEqual([]);
  const completed = await resumed.reconcile();
  expect(completed).toMatchObject([
    { kind: "output", text: "verified answer" },
    { kind: "turn-completed" },
  ]);
  await resumed.close();
  fixture.currentProcess.mockResolvedValue(false);
  const replay = new AgyTmuxAdapter(
    fixture.options,
    resumed.snapshot(),
    fixture.saved(),
  );
  expect((await replay.reconcile()).slice(1)).toEqual(completed);
  expect(fixture.start).toHaveBeenLastCalledWith(
    expect.objectContaining({
      argv: [native, "--mode", "auto", "--conversation", conversation],
    }),
  );
  expect(fixture.key).toHaveBeenCalledTimes(1);
});

it("reopens a confirmed dead pane and reports cancellation without replaying or emitting partial output", async () => {
  const fixture = fakePane();
  const first = new AgyTmuxAdapter(fixture.options);
  await first.newSession();
  await first.submit({ correlationId: "cancelled", text: "do some work" });
  await fixture.write("canceled");
  fixture.currentProcess.mockResolvedValue(false);
  const reopened = new AgyTmuxAdapter(
    fixture.options,
    first.snapshot(),
    fixture.saved(),
  );
  expect(await reopened.reconcile()).toMatchObject([
    { kind: "input" },
    { kind: "turn-completed", outcome: "interrupted" },
  ]);
  expect(reopened.snapshot().server).not.toBe(first.snapshot().server);
  expect(fixture.key).toHaveBeenCalledTimes(1);
});

it("offers a read-only attach and never sends keys into a pane with a writable client", async () => {
  const fixture = fakePane();
  const options = { ...fixture.options, ackMs: 3 };
  const adapter = new AgyTmuxAdapter(options);
  await adapter.newSession();
  expect((await adapter.attach()).args).toContain("-r");
  fixture.run.mockResolvedValue("focused\n");
  await expect(
    adapter.submit({ correlationId: "blocked", text: "not sent" }),
  ).rejects.toThrow("composer");
  expect(fixture.paste).not.toHaveBeenCalled();
  expect(fixture.key).not.toHaveBeenCalled();
});
