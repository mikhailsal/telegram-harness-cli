import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { AcpAdapter } from "../../../src/adapters/agy-acp/index.ts";

const output = {
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini models",
          buckets: [
            {
              id: "gemini-weekly",
              remaining_fraction: 0.625,
              reset_time: "2026-12-08T08:15:30Z",
            },
            {
              id: "gemini-5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
            { id: "preview", remaining_fraction: 0 },
          ],
        },
        { name: "Unused", buckets: [] },
      ],
    },
  },
};

type FakeMode = "modern" | "legacy" | "signed-out" | "stalled";

function usageScript(directory: string, mode: FakeMode): string {
  return `#!/usr/bin/env node
const assert = require("node:assert/strict");
assert.equal(process.env.THC_TEST_TOKEN, undefined);
assert.equal(process.env.THC_TEST_PRESERVED, "yes");
assert.equal(process.cwd(), ${JSON.stringify(directory)});
const mode = ${JSON.stringify(mode)};
if (process.argv[2] === "usage") {
  assert.deepEqual(process.argv.slice(2), ["usage", "--json"]);
  if (mode === "legacy") {
    console.error('Error: unexpected argument "usage".');
    process.exit(2);
  }
  if (mode === "signed-out") {
    console.error("Please sign in to view account usage.");
    process.exit(1);
  }
} else {
  assert.equal(mode, "legacy");
  assert.deepEqual(process.argv.slice(2), ["-p", "/usage", "--output-format", "json"]);
}
if (mode === "stalled") {
  const { writeFileSync, renameSync } = require("node:fs");
  process.on("SIGTERM", () => {});
  writeFileSync("usage.tmp", String(process.pid));
  renameSync("usage.tmp", "usage.pid");
  setInterval(() => {}, 1000);
} else {
  console.log(${JSON.stringify(JSON.stringify(output))});
}
`;
}

async function fakeAgy(mode: FakeMode) {
  const directory = await mkdtemp(join(tmpdir(), "thc-agy-usage-"));
  const executable = join(directory, "agy");
  await writeFile(executable, usageScript(directory, mode), { mode: 0o700 });
  const adapter = new AcpAdapter({
    executable,
    args: ["--sandbox"],
    cwd: directory,
    env: { ...process.env, THC_TEST_TOKEN: "test", THC_TEST_PRESERVED: "yes" },
    botTokenEnv: "THC_TEST_TOKEN",
    stderrPath: join(directory, "acp.stderr"),
  });
  return {
    adapter,
    directory,
    async close() {
      await adapter.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

it.each(["modern", "legacy"] as const)(
  "reads %s agy quota without opening an ACP session",
  async (mode) => {
    const fake = await fakeAgy(mode);
    try {
      const quota = await fake.adapter.readUsage(AbortSignal.timeout(5000));
      expect(quota).toEqual([
        {
          label: "Gemini models",
          windows: [
            {
              usedPercent: 37.5,
              durationMinutes: 10080,
              resetsAt: Date.parse("2026-12-08T08:15:30Z"),
            },
            { usedPercent: 0, durationMinutes: 300 },
            { usedPercent: 100, label: "preview" },
          ],
        },
      ]);
    } finally {
      await fake.close();
    }
  },
);

it("keeps the provider error when the usage subcommand exists but needs login", async () => {
  const fake = await fakeAgy("signed-out");
  try {
    await expect(
      fake.adapter.readUsage(AbortSignal.timeout(5000)),
    ).rejects.toMatchObject({
      code: 1,
      stderr: "Please sign in to view account usage.\n",
    });
  } finally {
    await fake.close();
  }
});

function terminateFixture(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

it("reaps a stalled quota process that ignores SIGTERM", async () => {
  const fake = await fakeAgy("stalled");
  const controller = new AbortController();
  const marker = join(fake.directory, "usage.pid");
  const result = fake.adapter
    .readUsage(controller.signal)
    .catch((error: unknown) => error);
  let pid: number | undefined;
  try {
    await vi.waitFor(
      () => {
        expect(existsSync(marker)).toBe(true);
      },
      { timeout: 3000 },
    );
    const childPid = Number(await readFile(marker, "utf8"));
    pid = childPid;
    controller.abort();
    expect(await result).toMatchObject({ signal: "SIGKILL" });
    expect(() => process.kill(childPid, 0)).toThrow("ESRCH");
    pid = undefined;
  } finally {
    controller.abort();
    if (pid !== undefined) terminateFixture(pid);
    await fake.close();
  }
});
