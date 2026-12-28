import { join } from "node:path";
import { z } from "zod";
import { ProtocolAdapter } from "../adapters/codex-protocol/index.js";
import {
  CodexTmuxAdapter,
  type TmuxDescriptor,
} from "../adapters/codex-tmux/index.js";
import { nativeCodex } from "../core/codex.js";
import { codexHome, withoutBotToken } from "../core/config.js";
import { unsentOutcome } from "../core/pending-answer.js";
import type { Store } from "../store/index.js";
import type { HarnessContext } from "./contract.js";

const pendingSchema = z.strictObject({
  correlationId: z.string(),
  envelope: z.string(),
});
const tmuxDescriptorSchema = z.strictObject({
  server: z.string(),
  localId: z.string(),
  identity: z.strictObject({
    paneId: z.string(),
    pid: z.string(),
    executable: z.string(),
    startTime: z.string(),
  }),
  cwd: z.string(),
  threadId: z.string(),
  rolloutPath: z.string(),
  cursor: z.number().int().nonnegative(),
  startedAt: z.number(),
  originator: z.string(),
});
/** The saved descriptor of a Codex session, in either mode. */
export const codexDescriptorSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("protocol"), sessionId: z.string() }),
  z.strictObject({ kind: z.literal("tmux"), descriptor: tmuxDescriptorSchema }),
]);
export type CodexDescriptor = z.infer<typeof codexDescriptorSchema>;

export function parseDescriptor(raw: string): CodexDescriptor {
  return codexDescriptorSchema.parse(JSON.parse(raw) as unknown);
}
export function pendingSubmissions(store: Store) {
  return store
    .listTurns(["queued", "submitting", "active", "uncertain"])
    .flatMap((turn) => {
      const raw = store.getCursor(`tmux-submission/${turn.id}`);
      return raw ? [pendingSchema.parse(JSON.parse(raw) as unknown)] : [];
    });
}
export function protocolAdapter(
  { directory, config, store }: HarnessContext,
  sessionId?: string,
): ProtocolAdapter {
  return new ProtocolAdapter({
    socketPath:
      config.codex.socket ??
      join(codexHome(config), "app-server-control", "app-server-control.sock"),
    cwd: directory,
    sandbox: config.sandbox,
    approvalPolicy: "on-request",
    codexPath: config.codex.executable,
    ...(sessionId ? { sessionId } : {}),
    uncertainCorrelationIds: store
      .listTurns(["submitting", "uncertain", "active"])
      .map((turn) => turn.id),
    uncertainApprovalIds: store
      .listRequests(["answering"])
      .filter((request) => !unsentOutcome(store, request.id))
      .map(
        (request) =>
          z
            .object({ requestId: z.string() })
            .parse(JSON.parse(request.payload) as unknown).requestId,
      ),
  });
}
async function tmuxOptions({ directory, config, store }: HarnessContext) {
  const env = withoutBotToken(config.token);
  return {
    cwd: directory,
    codexHome: codexHome(config),
    sandbox: config.sandbox,
    executable: await nativeCodex(config.codex.executable, directory, env),
    env,
    ackTimeoutMs: config.submit_ack_timeout * 1000,
    persistSubmission: submissionSaver(store),
    saveDescriptor: (descriptor: TmuxDescriptor) => {
      store.setCursor(
        "adapter-descriptor",
        JSON.stringify({ kind: "tmux", descriptor }),
      );
    },
  };
}
/** Saves a tmux submission so that a restarted bridge can match its echo. */
export function submissionSaver(store: Store) {
  return (submission: z.infer<typeof pendingSchema>): Promise<void> => {
    store.setCursor(
      `tmux-submission/${submission.correlationId}`,
      JSON.stringify(submission),
    );
    return Promise.resolve();
  };
}
export async function tmuxAdapter(
  context: HarnessContext,
  saved?: CodexDescriptor,
): Promise<CodexTmuxAdapter> {
  const options = await tmuxOptions(context);
  return saved?.kind === "tmux"
    ? CodexTmuxAdapter.restore(
        options,
        saved.descriptor,
        pendingSubmissions(context.store),
      )
    : new CodexTmuxAdapter(options);
}
