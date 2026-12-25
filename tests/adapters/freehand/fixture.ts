import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, vi } from "vitest";
import type {
  AdapterEvent,
  HarnessAdapter,
  HarnessSettings,
} from "../../../src/adapters/contract.js";
import { parseConfig } from "../../../src/core/config.js";
import { freehandHarness } from "../../../src/harnesses/freehand.js";
import { openStore } from "../../../src/store/index.js";
import { fakeFreehandExecutable } from "../../fakes/freehand.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

export async function setup() {
  const root = await mkdtemp(join(tmpdir(), "thc-freehand-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "project");
  const home = join(root, "home");
  await Promise.all([mkdir(directory), mkdir(home)]);
  vi.stubEnv("FREEHAND_HOME", home);
  vi.stubEnv("THC_TEST_FREEHAND_TOKEN", "fixture-value");
  const executable = join(root, "fake-freehand");
  await writeFile(executable, fakeFreehandExecutable, { mode: 0o700 });
  const store = openStore(join(root, "store.db"));
  cleanups.push(() => {
    store.close();
    return Promise.resolve();
  });
  const config = parseConfig({
    token: { env: "THC_TEST_FREEHAND_TOKEN" },
    allowlist: [1],
    sandbox: "danger-full-access",
    harness: "freehand",
    freehand: { executable },
  });
  const context = { config, directory, store };
  const open = async () => {
    const adapter = await freehandHarness.open(context);
    cleanups.push(() => adapter.close());
    const { id } = await adapter.newSession();
    freehandHarness.persist(adapter, store, id);
    return new Conversation(adapter);
  };
  return { ...context, home, executable, open };
}

export class Conversation {
  readonly adapter: HarnessAdapter;
  readonly seen: AdapterEvent[] = [];
  private readonly events: AsyncIterator<AdapterEvent>;
  constructor(adapter: HarnessAdapter) {
    this.adapter = adapter;
    this.events = adapter.observe()[Symbol.asyncIterator]();
  }

  async receive(match: (event: AdapterEvent) => boolean) {
    for (;;) {
      const next = await this.events.next();
      if (next.done) throw new Error("The adapter stream ended early");
      this.seen.push(next.value);
      if (match(next.value)) return next.value;
    }
  }
  completed() {
    return this.receive(({ kind }) => kind === "turn-completed");
  }
  async submit(text: string, settings?: HarnessSettings): Promise<string> {
    const { turnId } = await this.adapter.submit({
      correlationId: `request-${text}`,
      text,
      ...(settings ? { settings } : {}),
    });
    if (!turnId) throw new Error("Expected a turn ID");
    return turnId;
  }
  async turn(text: string, settings?: HarnessSettings) {
    await this.submit(text, settings);
    return this.completed();
  }
  /** The PID of the command that a holding turn runs. */
  async toolPid(): Promise<number> {
    const { progress } = await this.receive(
      (event) => event.progress?.kind === "command",
    );
    return Number(progress?.detail?.split(" ")[1]);
  }
}

export function answer(event: AdapterEvent) {
  expect(event.outcome).toBe("completed");
  return JSON.parse(event.text ?? "") as {
    prompt: string;
    args: string[];
    id: string;
    resumed: boolean;
    token: string | null;
    separator: string;
    server: number;
  };
}

export async function sessionConfig(home: string, id: string) {
  const path = join(home, "sessions", id, "config.json");
  return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
}
