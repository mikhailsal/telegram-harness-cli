import { chmod, copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AcpAdapter } from "../../../src/adapters/agy-acp/index.ts";
import type { AdapterEvent } from "../../../src/adapters/contract.ts";

const fake = fileURLToPath(
  new URL("../../fakes/agy-acp-agent.ts", import.meta.url),
);

export async function createAdapter(
  fixture: string,
  scenario = "",
  sessionId?: string,
  allowTool?: (tool: { name: string | null | undefined }) => Promise<boolean>,
  acpMode?: "auto",
) {
  const directory = await mkdtemp(join(tmpdir(), "thc-agy-acp-"));
  const executable = join(directory, "agy.ts");
  await copyFile(fake, executable);
  await chmod(executable, 0o700);
  const adapter = new AcpAdapter({
    cwd: directory,
    executable,
    stderrPath: join(directory, "acp.stderr"),
    args: [
      fileURLToPath(
        new URL(`../../fixtures/agy-acp/${fixture}.jsonl`, import.meta.url),
      ),
      scenario,
    ],
    env: {
      ...process.env,
      THC_ACP_TEST_BOT_TOKEN: "test-only",
      THC_ACP_TEST_PRESERVED: "yes",
    },
    botTokenEnv: "THC_ACP_TEST_BOT_TOKEN",
    ...(allowTool
      ? { allowTool: async (tool) => allowTool({ name: tool.name }) }
      : {}),
    ...(acpMode ? { mode: acpMode } : {}),
    ...(sessionId === undefined ? {} : { sessionId }),
  });
  return {
    adapter,
    events: adapter.observe()[Symbol.asyncIterator](),
    async close() {
      await adapter.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

export async function until(
  events: AsyncIterator<AdapterEvent>,
  kind: AdapterEvent["kind"],
) {
  const seen: AdapterEvent[] = [];
  for (;;) {
    const next = await events.next();
    if (next.done) throw new Error(`ACP stopped before ${kind}`);
    seen.push(next.value);
    if (next.value.kind === kind) return { event: next.value, seen };
  }
}

export function submit(adapter: AcpAdapter, id: string) {
  return adapter.submit({ correlationId: id, text: id });
}
