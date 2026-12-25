import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { AgyTmuxAdapter } from "../adapters/agy-tmux/index.js";
import {
  descriptorSchema,
  type AgyTmuxDescriptor,
} from "../adapters/agy-tmux/identity.js";
import { submissionSchema } from "../adapters/agy-tmux/submission.js";
import type { HarnessAdapter } from "../adapters/contract.js";
import {
  ConfigurationError,
  withoutBotToken,
  type Config,
} from "../core/config.js";
import { assertAgyProcessExited } from "./agy.js";
import type { Store } from "../store/index.js";
import type { HarnessContext, HarnessDefinition } from "./contract.js";
import { agyTmuxTelegram } from "./telegram.js";

const exec = promisify(execFile);
const kind = "agy-tmux";
function requireAdapter(adapter: HarnessAdapter): AgyTmuxAdapter {
  if (!(adapter instanceof AgyTmuxAdapter))
    throw new Error("Expected Antigravity tmux adapter");
  return adapter;
}
export function checkAgyTmuxSandbox(config: Config): void {
  if (config.sandbox !== "danger-full-access")
    throw new ConfigurationError([
      {
        path: "sandbox",
        message:
          "Antigravity tmux requires danger-full-access; use ACP for restricted modes",
      },
    ]);
}
export async function nativeAgy(
  config: Config,
  directory: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const name = config.agy.executable;
  const path = await realpath(
    name.includes("/")
      ? resolve(directory, name)
      : (
          await exec("which", ["--", name], { cwd: directory, env })
        ).stdout.trim(),
  );
  await access(path, constants.X_OK);
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const magic = Buffer.alloc(4);
    if (
      !(await file.stat()).isFile() ||
      (await file.read(magic)).bytesRead !== 4 ||
      !magic.equals(Buffer.from([127, 69, 76, 70]))
    )
      throw new Error("Antigravity tmux requires a native agy executable");
  } finally {
    await file.close();
  }
  return path;
}
async function setup(directory: string, config: Config) {
  checkAgyTmuxSandbox(config);
  const env = withoutBotToken(config.token);
  const executable = await nativeAgy(config, directory, env);
  const cwd = await realpath(directory);
  return { env, executable, cwd };
}
function parse(raw: string): AgyTmuxDescriptor {
  return descriptorSchema.parse(JSON.parse(raw) as unknown);
}
async function adapter(
  context: HarnessContext,
  saved?: AgyTmuxDescriptor,
): Promise<AgyTmuxAdapter> {
  const { config, store, directory } = context;
  await assertAgyProcessExited(store);
  const { env, executable, cwd } = await setup(directory, config);
  if (saved && (saved.cwd !== cwd || saved.pane.executable !== executable))
    throw new Error(
      "Saved Antigravity tmux descriptor does not match this project",
    );
  const pending = loadPending(store, saved);
  const home = env.HOME ?? homedir();
  const gemini = join(
    await realpath(home),
    ".gemini",
    "antigravity-cli",
    "brain",
  );
  return new AgyTmuxAdapter(
    {
      cwd,
      executable,
      env,
      root: gemini,
      ackMs: config.submit_ack_timeout * 1000,
      isPending: (id) =>
        ["submitting", "active", "uncertain"].includes(
          store.getTurn(id)?.status ?? "",
        ),
      saveDescriptor: (next) => {
        store.setCursor("adapter-descriptor", JSON.stringify(next));
      },
      saveSubmission: (sent) => {
        store.setCursor(
          `agy-tmux-submission/${sent.correlationId}`,
          JSON.stringify(sent),
        );
      },
    },
    saved,
    pending,
  );
}
function loadPending(store: Store, saved?: AgyTmuxDescriptor) {
  const pending =
    saved &&
    store.listTurns(["submitting", "active", "uncertain"]).flatMap((turn) => {
      const raw = store.getCursor(`agy-tmux-submission/${turn.id}`);
      if (!raw) return [];
      const submission = submissionSchema.parse(JSON.parse(raw) as unknown);
      if (
        submission.sessionId !== saved.sessionId ||
        submission.correlationId !== turn.id
      )
        throw new Error("Saved Antigravity submission identity does not match");
      return [submission];
    });
  if (pending && pending.length > 1)
    throw new Error("Multiple pending Antigravity tmux submissions");
  return pending?.[0];
}
export const agyTmuxHarness: HarnessDefinition = {
  id: "agy",
  displayName: "Antigravity",
  telegram: agyTmuxTelegram,
  preflight: async (directory, config) => {
    const { env } = await setup(directory, config);
    await exec("tmux", ["-V"], { env, timeout: 5000 });
  },
  sessionKind: () => kind,
  ownsSession: (value) => value === kind,
  open: (context) => {
    const raw = context.store.getCursor("adapter-descriptor");
    return adapter(context, raw ? parse(raw) : undefined);
  },
  fresh: (context) => adapter(context),
  describe: (value) => JSON.stringify(requireAdapter(value).snapshot()),
  persist: (value, store) => {
    store.setCursor(
      "adapter-descriptor",
      JSON.stringify(requireAdapter(value).snapshot()),
    );
  },
  externalId: (raw) => parse(raw).sessionId,
  sessionLost: () => false,
  mayStartService: () => false,
  serviceDown: () => false,
  terminate: (value) => requireAdapter(value).terminate(),
  probeSearch: () =>
    Promise.reject(
      new Error(
        "This adapter cannot execute a search probe inside the agent context",
      ),
    ),
};
