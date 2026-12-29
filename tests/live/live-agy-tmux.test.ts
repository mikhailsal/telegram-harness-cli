import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  descriptorSchema,
  guardLaunch,
} from "../../src/adapters/agy-tmux/identity.ts";
import { liveProcess } from "../../src/adapters/pane-process.ts";
import { idle } from "../../src/adapters/agy-tmux/pane.ts";
import {
  requestMatches,
  transcript,
} from "../../src/adapters/agy-tmux/transcript.ts";
import { TmuxRunner } from "../../src/adapters/tmux-runner.ts";
import { parseConfig, type Config } from "../../src/core/config.ts";
import { startBridge } from "../../src/core/runtime.ts";
import { FakeServices } from "../fakes/servers.ts";
import { inspect, turnFor, waitFor, type RunnerState } from "./live-runtime.ts";

const scratch = process.env.THC_AGY_TMUX_LIVE_DIR;
const budget = 55_000;

/**
 * Trusts the scratch workspace for these panes only. The bridge accepts just the
 * native executable, so a wrapper script cannot add the flag, and the user's
 * saved Antigravity settings stay as they are.
 */
function trustScratch(root: string): void {
  const launch = Reflect.get(
    TmuxRunner.prototype,
    "start",
  ) as TmuxRunner["start"];
  const settings = JSON.stringify({
    trustedWorkspaces: [root],
    toolPermission: "always-proceed",
  });
  vi.spyOn(TmuxRunner.prototype, "start").mockImplementation(function (
    this: TmuxRunner,
    options,
  ) {
    return launch.call(this, {
      ...options,
      argv: [...options.argv, "--settings", settings],
    });
  });
}
function start(root: string, config: Config, bot: FakeServices) {
  const controller = new AbortController();
  const state: RunnerState = {};
  const run = startBridge(root, config, {
    signal: controller.signal,
    apiRoot: bot.url,
    tickIntervalMs: 100,
  }).catch((error: unknown) => {
    state.error =
      error instanceof Error
        ? error
        : new Error("Antigravity tmux bridge failed");
  });
  return {
    state,
    async stop() {
      controller.abort();
      await run;
    },
  };
}

type Bridge = ReturnType<typeof start>;
function descriptor(root: string) {
  const raw = inspect(root)?.cursors["adapter-descriptor"];
  if (!raw) return;
  const saved = descriptorSchema.parse(JSON.parse(raw) as unknown);
  if (saved.cwd !== root)
    throw new Error("Saved pane does not belong to the acceptance workspace");
  return saved;
}
function delivery(bot: FakeServices, marker: string): number {
  return bot.delivered.filter(({ body }) =>
    JSON.stringify(body).includes(marker),
  ).length;
}
async function delivered(
  root: string,
  update: number,
  marker: string,
  bot: FakeServices,
  run: Bridge,
): Promise<void> {
  await waitFor(
    () =>
      turnFor(inspect(root), update)?.status === "completed" &&
      delivery(bot, marker) === 1,
    `one Bot API reply for update ${String(update)}`,
    run.state,
    budget,
  );
}
function prompt(barrier: string, marker: string): string {
  return `Call the shell tool once with exactly: touch ${barrier}.started; for i in $(seq 1 35); do if test -f ${barrier}.release; then break; fi; sleep 1; done. Wait for it to finish, then reply with exactly ${marker}. Do not use other tools or create other files.`;
}

async function paneIdle(root: string, run: Bridge) {
  return waitFor(
    async () => {
      const saved = descriptor(root);
      if (!saved) return;
      const runner = new TmuxRunner(saved.server);
      return idle(await runner.capture(saved.pane)) ? saved : undefined;
    },
    "native Antigravity composer (open agy once to sign in and finish onboarding)",
    run.state,
    20_000,
  );
}
async function terminatePane(root: string): Promise<void> {
  const saved = descriptor(root);
  if (!saved || !(await liveProcess(saved.pane))) return;
  const runner = new TmuxRunner(saved.server);
  await guardLaunch(saved, saved.pane.executable);
  await runner.guardWorkspace(saved.pane, root);
  await runner.run("kill-server");
  await waitFor(
    async () => !(await liveProcess(saved.pane)),
    "owned pane exit",
    {},
    10_000,
  );
}

async function checkEcho(
  root: string,
  update: number,
  marker: string,
): Promise<void> {
  const saved = descriptor(root);
  const db = inspect(root);
  const turn = turnFor(db, update);
  if (!saved?.conversation || !turn)
    throw new Error("Missing conversation binding or turn");
  const stored = db?.cursors[`agy-tmux-submission/${turn.id}`];
  if (!stored) throw new Error("Missing durable input receipt");
  const submission = JSON.parse(stored) as { envelope: string };
  const rows = await transcript(
    join(homedir(), ".gemini", "antigravity-cli", "brain"),
    saved.conversation,
  );
  expect(
    rows?.filter((row) => requestMatches(row, submission.envelope)),
  ).toHaveLength(1);
  expect(
    rows?.filter(
      (row) =>
        row.type === "PLANNER_RESPONSE" && row.content?.trim() === marker,
    ),
  ).toHaveLength(1);
}

async function testResume(
  root: string,
  config: Config,
  bot: FakeServices,
  replace: (run: Bridge) => void,
): Promise<Bridge> {
  const first = start(root, config, bot);
  replace(first);
  const pane = await paneIdle(root, first);
  const marker = `THC-RESUME-${randomUUID()}`;
  const barrier = "acceptance-turn";
  bot.input(1, prompt(barrier, marker));
  await waitFor(
    () =>
      existsSync(join(root, `${barrier}.started`)) &&
      turnFor(inspect(root), 1)?.status === "active",
    "accepted input with an active native tool",
    first.state,
    budget,
  );
  await first.stop();
  expect(turnFor(inspect(root), 1)?.status).toBe("active");
  await writeFile(join(root, `${barrier}.release`), "release\n", {
    flag: "wx",
  });
  await paneIdle(root, first);
  expect(delivery(bot, marker)).toBe(0);
  const restarted = start(root, config, bot);
  replace(restarted);
  await delivered(root, 1, marker, bot, restarted);
  expect(descriptor(root)?.pane).toEqual(pane.pane);
  await checkEcho(root, 1, marker);
  await restarted.stop();
  const last = start(root, config, bot);
  replace(last);
  const followup = `THC-FOLLOWUP-${randomUUID()}`;
  bot.input(2, `Reply with exactly ${followup}. Use no tools.`);
  await delivered(root, 2, followup, bot, last);
  await checkEcho(root, 2, followup);
  expect(delivery(bot, marker)).toBe(1);
  return last;
}

async function testPaneLoss(
  root: string,
  bot: FakeServices,
  run: Bridge,
): Promise<void> {
  const old = await paneIdle(root, run);
  const marker = `THC-INTERRUPTED-${randomUUID()}`;
  const barrier = "acceptance-interrupt";
  bot.input(3, prompt(barrier, marker));
  await waitFor(
    () =>
      existsSync(join(root, `${barrier}.started`)) &&
      turnFor(inspect(root), 3)?.status === "active",
    "active tool before killing the owned pane",
    run.state,
    budget,
  );
  await terminatePane(root);
  await writeFile(join(root, `${barrier}.release`), "release\n", {
    flag: "wx",
  });
  const next = await waitFor(
    () => {
      const saved = descriptor(root);
      if (
        saved?.server !== old.server &&
        turnFor(inspect(root), 3)?.status === "interrupted"
      )
        return saved;
    },
    "reopened native pane and interrupted Telegram turn",
    run.state,
    budget,
  );
  expect(next.conversation).toBe(old.conversation);
  const followup = `THC-REOPENED-${randomUUID()}`;
  bot.input(4, `Reply with exactly ${followup}. Use no tools.`);
  await delivered(root, 4, followup, bot, run);
  await checkEcho(root, 4, followup);
  expect(delivery(bot, marker)).toBe(0);
}

it.skipIf(!scratch)(
  "delivers a completed native tmux answer after restart and interrupts an abruptly closed pane",
  async () => {
    if (!scratch) throw new Error("Expected the acceptance workspace");
    const root = join(scratch, "workspace");
    trustScratch(root);
    await mkdir(join(root, ".thc"));
    const token = join(root, ".thc", "acceptance-token");
    await writeFile(token, "123:synthetic", { mode: 0o600 });
    const config = parseConfig({
      token: { file: token },
      allowlist: [1],
      harness: "agy",
      agy: {
        adapter: "tmux",
        executable: process.env.THC_AGY_LIVE_EXECUTABLE ?? "agy",
      },
      sandbox: "danger-full-access",
      status: "off",
      update_check: false,
    });
    const bot = new FakeServices();
    await bot.start();
    let running: Bridge | undefined;
    try {
      const last = await testResume(root, config, bot, (next) => {
        running = next;
      });
      await testPaneLoss(root, bot, last);
    } finally {
      try {
        await running?.stop();
      } finally {
        try {
          await terminatePane(root);
        } finally {
          vi.restoreAllMocks();
          await bot.close();
        }
      }
    }
  },
  215_000,
);
