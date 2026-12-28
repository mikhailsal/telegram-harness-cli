import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CommandsNotStoppedError } from "../adapters/contract.js";
import { Store } from "../store/index.js";
import { withoutBotToken, type Config } from "../core/config.js";
import { harnessDefinition } from "../harnesses/registry.js";
import type { Arguments } from "./arguments.js";
import { allowedFlags } from "./arguments.js";
import type { CliDependencies } from "./context.js";
import { CliError } from "./errors.js";

async function attachAgy(
  args: Arguments,
  deps: CliDependencies,
  directory: string,
  config: Config,
): Promise<void> {
  const handoff = await import("../core/agy-attach.js");
  const request = await handoff.requestAgyAttach(
    directory,
    args.flags.has("now"),
  );
  try {
    await waitForAgyPark(handoff, request.id, deps, directory, config);
    const session = await agySession(directory);
    await runAgyTui(
      handoff,
      request.id,
      session.externalId,
      deps,
      directory,
      config,
    );
  } finally {
    await handoff.updateAgyAttach(directory, request.id, "resume");
  }
}
async function waitForAgyPark(
  handoff: typeof import("../core/agy-attach.js"),
  id: string,
  deps: CliDependencies,
  directory: string,
  config: Config,
): Promise<void> {
  const deadline = deps.now() + config.attach_wait_timeout * 1000;
  for (;;) {
    const state = await handoff.readAgyAttach(directory);
    if (state?.id !== id)
      throw new CliError(
        "E_DEPENDENCY",
        "The bridge did not retain the attach handoff",
        "thc status",
        4,
      );
    if (state.phase === "parked") return;
    if (deps.now() >= deadline)
      throw new CliError(
        "E_DEPENDENCY",
        "The running bridge did not park before the attach timeout",
        "thc status",
        4,
      );
    await deps.sleep(250);
  }
}
async function agySession(directory: string) {
  const { assertAgyProcessExited } = await import("../harnesses/agy.js");
  const store = new Store(join(directory, ".thc", "store.db"), true);
  try {
    await assertAgyProcessExited(store);
    const active = store.getCursor("active-session");
    const session = active ? store.getSession(active) : undefined;
    if (session) return session;
  } finally {
    store.close();
  }
  throw new CliError(
    "E_DEPENDENCY",
    "The bridge has no active agy session to attach",
    "thc status",
    4,
  );
}
async function runAgyTui(
  handoff: typeof import("../core/agy-attach.js"),
  id: string,
  externalId: string,
  deps: CliDependencies,
  directory: string,
  config: Config,
): Promise<void> {
  const { agySafety, agyTuiArgs, readAgySettings } =
    await import("../harnesses/agy.js");
  agySafety(config, directory, await readAgySettings());
  const tokenEnv = "env" in config.token ? config.token.env : undefined;
  const env = Object.fromEntries(
    Object.entries(deps.env).filter(([key]) => key !== tokenEnv),
  );
  await deps.exec(
    process.execPath,
    [
      fileURLToPath(new URL("./agy-terminal.js", import.meta.url)),
      directory,
      id,
      config.agy.executable,
      ...agyTuiArgs(config),
      "--conversation",
      externalId,
    ],
    {
      cwd: directory,
      env,
      inherit: true,
      onSpawn: async (pid) => {
        const identity = await handoff.processIdentity(pid);
        if (
          !identity ||
          !(await handoff.updateAgyAttach(directory, id, "running", identity))
        )
          throw new Error("The bridge lost the attach handoff");
      },
    },
  );
}

type OpenAdapter = NonNullable<CliDependencies["openAdapter"]>;
type Adapter = Awaited<ReturnType<OpenAdapter>>;
async function interruptNow(
  adapter: Adapter,
  turnId: string,
  deps: CliDependencies,
): Promise<void> {
  try {
    await adapter.interrupt(turnId);
  } catch (error) {
    if (!(error instanceof CommandsNotStoppedError)) throw error;
    // The terminal that opens next shows what still runs.
    deps.stderr(`${error.message}.\n`);
  }
}

async function waitForTurn(
  store: Store,
  adapter: Adapter,
  args: Arguments,
  timeout: number,
  deps: CliDependencies,
): Promise<void> {
  const deadline = Date.now() + timeout * 1000;
  let active = store.listTurns(["submitting", "active", "uncertain"]);
  if (args.flags.has("now") && active.length) {
    const turn = active[0];
    if (!turn?.externalTurnId)
      throw new CliError(
        "E_DEPENDENCY",
        "Cannot identify the active turn for interruption",
        "Wait for the turn or use thc status",
        4,
      );
    await interruptNow(adapter, turn.externalTurnId, deps);
  }
  while (active.length) {
    if (Date.now() >= deadline)
      throw new CliError(
        "E_DEPENDENCY",
        "The active turn did not finish before the attach timeout",
        "thc status",
        4,
      );
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    active = store.listTurns(["submitting", "active", "uncertain"]);
  }
}

export async function attach(
  args: Arguments,
  deps: CliDependencies,
  directory: string,
  config: Config,
): Promise<void> {
  allowedFlags(args, ["now"]);
  if (config.harness === "claudecode" || config.harness === "freehand")
    throw new CliError(
      "E_DEPENDENCY",
      `${harnessDefinition(config).displayName} sessions do not support thc attach`,
      "Continue the conversation in Telegram or run thc status",
      4,
    );
  if (config.harness === "agy" && config.agy.adapter === "acp") {
    await attachAgy(args, deps, directory, config);
    return;
  }
  const tmuxAgy = config.harness === "agy" && config.agy.adapter === "tmux";
  if (tmuxAgy && args.flags.has("now"))
    throw new CliError(
      "E_USAGE",
      "Antigravity tmux attach is read-only and cannot interrupt a turn",
      "thc attach",
      2,
    );
  const path = join(directory, ".thc", "store.db");
  const store = new Store(path, true);
  try {
    const factory =
      deps.openAdapter ?? (await import("../core/adapter.js")).openAdapter;
    const adapter = await factory(directory, config, store);
    try {
      if (!tmuxAgy) {
        await adapter.reconcile(store.getCursor("adapter-cursor"));
        await waitForTurn(
          store,
          adapter,
          args,
          config.attach_wait_timeout,
          deps,
        );
      }
      const target = await adapter.attach();
      await deps.exec(target.command, target.args, {
        cwd: directory,
        env: withoutBotToken(config.token, { ...deps.env, ...target.env }),
        inherit: true,
      });
    } finally {
      await adapter.close();
    }
  } finally {
    store.close();
  }
}
