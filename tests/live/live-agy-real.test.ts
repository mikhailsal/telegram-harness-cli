import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { AcpPendingRequests } from "../../src/adapters/agy-acp/pending.ts";
import {
  parseAcpRequest,
  requestResult,
} from "../../src/adapters/agy-acp/requests.ts";
import { parseConfig, type Config } from "../../src/core/config.ts";
import { startBridge } from "../../src/core/runtime.ts";
import { openAgyAdapter } from "../../src/harnesses/agy.ts";
import { openStore } from "../../src/store/index.ts";
import { FakeServices } from "../fakes/servers.ts";
import { approvalCallback } from "./live-checks.ts";
import { inspect, turnFor, waitFor, type RunnerState } from "./live-runtime.ts";

function isolatedPaths() {
  const {
    THC_AGY_LIVE_ROOT: root,
    THC_AGY_LIVE_WRAPPER: wrapper,
    THC_AGY_LIVE_APP_DATA: profile,
  } = process.env;
  if (!root && !wrapper && !profile) return;
  if (
    !root ||
    wrapper !== join(root, "agy-isolated.sh") ||
    !profile ||
    dirname(profile) !== join(homedir(), ".gemini") ||
    !basename(profile).startsWith("thc-live-")
  )
    throw new Error("Expected a disposable profile from scripts/test-live.ts");
  return {
    root: join(root, "workspace"),
    outside: join(root, "outside.txt"),
    wrapper,
    settings: join(profile, "settings.json"),
  };
}
type Paths = NonNullable<ReturnType<typeof isolatedPaths>>;
const paths = isolatedPaths();
const waitBudget = 40_000;

async function workspace({ root, wrapper }: Paths): Promise<Config> {
  await mkdir(join(root, ".thc"), { recursive: true });
  const token = join(root, "token");
  await writeFile(token, "123:synthetic", { mode: 0o600 });
  const store = openStore(join(root, ".thc", "store.db"));
  try {
    store.setCursor("harness-settings/desired/agy", '{"effort":"low"}');
  } finally {
    store.close();
  }
  return parseConfig({
    token: { file: token },
    allowlist: [1],
    sandbox: "workspace-write",
    harness: "agy",
    agy: { executable: wrapper },
    update_check: false,
    status: "off",
  });
}

function launch(paths: Paths, config: Config, services: FakeServices) {
  const controller = new AbortController();
  const state: RunnerState = {};
  const run = startBridge(paths.root, config, {
    apiRoot: services.url,
    signal: controller.signal,
    tickIntervalMs: 50,
    adapterFactory: (context) => openAgyAdapter(context, paths.settings),
  }).catch((error: unknown) => {
    state.error = error instanceof Error ? error : new Error("Bridge failed");
  });
  return {
    state,
    async stop() {
      controller.abort();
      await run;
      if (state.error) throw state.error;
    },
  };
}

function writePrompt(file: string): string {
  return `Call your file-edit tool now to create ${file} with the text THC LIVE CHECK. Your next action is the tool call. Let the tool handle any permission dialog.`;
}

function waitPrompt(marker: string): string {
  return `Use your terminal tool to run exactly: printf started > '${marker}'; sleep 20. Wait for the command to finish before replying.`;
}

function pendingApproval(root: string, update: number, path: string) {
  const database = inspect(root);
  const turn = turnFor(database, update);
  if (turn?.status !== "active") return;
  const row = database?.requests.find(
    (request) =>
      request.turnId === turn.id &&
      request.kind === "approval" &&
      request.status === "pending" &&
      request.payload.includes(path),
  );
  if (!row) return;
  const card = database?.transients.find(
    (item) => item.id === `request/${row.id}`,
  );
  return card?.messageId == null
    ? undefined
    : { row, turn, messageId: card.messageId };
}

function deliveredAnswer(root: string, update: number, marker: string) {
  const database = inspect(root);
  const turn = turnFor(database, update);
  if (turn?.status !== "completed") return;
  const answers = database?.messages.filter(
    (message) =>
      message.turnId === turn.id &&
      message.author === "assistant" &&
      message.text.includes(marker),
  );
  if (answers?.length) return { database, answers };
}

function recordRejectedWrite(target: string) {
  const receive = Object.getOwnPropertyDescriptor(
    AcpPendingRequests.prototype,
    "receive",
  )?.value as AcpPendingRequests["receive"] | undefined;
  if (!receive) throw new Error("Cannot observe ACP permission responses");
  let rejected = false;
  const spy = vi.spyOn(AcpPendingRequests.prototype, "receive");
  spy.mockImplementation(function (this: AcpPendingRequests, ...args) {
    const [message, , , , , respond] = args;
    const request = parseAcpRequest(message.method, message.params);
    if (
      request?.kind !== "approval" ||
      !JSON.stringify(message.params).includes(target)
    )
      return receive.apply(this, args);
    const denial = requestResult(request, {
      kind: "approval",
      approved: false,
    });
    args[5] = async (id, result) => {
      await respond(id, result);
      if (JSON.stringify(result) === JSON.stringify(denial)) rejected = true;
    };
    return receive.apply(this, args);
  });
  return {
    rejected: () => rejected,
    restore: () => {
      spy.mockRestore();
    },
  };
}

async function queuedAfterRestart(
  paths: Paths,
  config: Config,
  services: FakeServices,
  replace: (run: ReturnType<typeof launch>) => void,
): Promise<ReturnType<typeof launch>> {
  const { root } = paths;
  const first = launch(paths, config, services);
  replace(first);
  const target = join(root, "started.txt");
  services.input(1, waitPrompt(target));
  await waitFor(
    () =>
      turnFor(inspect(root), 1)?.status === "active" &&
      (existsSync(target) || pendingApproval(root, 1, target) !== undefined),
    "running tool or open command approval",
    first.state,
    waitBudget,
  );
  const saved = inspect(root)?.cursors["active-session"];
  expect(saved).toBeTruthy();
  const marker = `THC-${randomUUID()}`;
  services.input(2, `Reply exactly ${marker}. Use no tools.`);
  await waitFor(
    () => turnFor(inspect(root), 2)?.status === "queued",
    "queued follow-up",
    first.state,
    waitBudget,
  );
  await first.stop();
  const restarted = launch(paths, config, services);
  replace(restarted);
  const { database, answers } = await waitFor(
    () => deliveredAnswer(root, 2, marker),
    "queued answer after resume",
    restarted.state,
    waitBudget,
  );
  expect(database?.cursors["active-session"]).toBe(saved);
  expect(turnFor(database, 1)?.status).toBe("interrupted");
  expect(answers).toHaveLength(1);
  return restarted;
}

async function denyWrite(
  root: string,
  target: string,
  update: number,
  services: FakeServices,
  state: RunnerState,
  decisionSource?: ReturnType<typeof recordRejectedWrite>,
): Promise<void> {
  services.input(update, writePrompt(target));
  const decision = await waitFor(
    () =>
      pendingApproval(root, update, target) ??
      (turnFor(inspect(root), update)?.status === "completed"
        ? "finished"
        : undefined),
    "restricted write attempt",
    state,
    waitBudget,
  );
  if (decisionSource) {
    expect(decision).toBe("finished");
    expect(decisionSource.rejected()).toBe(true);
  }
  if (decision !== "finished")
    services.updates.push(
      approvalCallback(
        update + 1,
        decision.messageId,
        `p:${decision.row.id}:d`,
      ),
    );
  await waitFor(
    () => turnFor(inspect(root), update)?.status === "completed",
    "turn after denial",
    state,
    waitBudget,
  );
  expect(existsSync(target)).toBe(false);
  expect(
    inspect(root)?.inbox.find((row) => row.updateId === update)?.status,
  ).toBe("consumed");
}

it.skipIf(!paths)(
  "resumes an isolated real ACP conversation and denies a scratch write",
  async () => {
    if (!paths)
      throw new Error("The isolated Antigravity profiles are required");
    const config = await workspace(paths);
    const services = new FakeServices();
    const outsideDecision = recordRejectedWrite(paths.outside);
    let running: ReturnType<typeof launch> | undefined;
    await services.start();
    try {
      const restarted = await queuedAfterRestart(
        paths,
        config,
        services,
        (run) => {
          running = run;
        },
      );
      await denyWrite(
        paths.root,
        paths.outside,
        3,
        services,
        restarted.state,
        outsideDecision,
      );
      await restarted.stop();
      running = launch(paths, { ...config, sandbox: "read-only" }, services);
      const target = join(paths.root, "read-only.txt");
      await denyWrite(paths.root, target, 5, services, running.state);
    } finally {
      try {
        await running?.stop();
      } finally {
        outsideDecision.restore();
        await services.close();
      }
    }
  },
  160_000,
);
