import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  ConfigurationError,
  codexHome,
  loadConfig,
  noticeCredentials,
  parseConfig,
  redact,
  resolveCredentials,
  resolveToken,
} from "../../src/core/config.ts";

vi.mock("node:fs/promises", { spy: true });

const valid = {
  token: { env: "BOT_TOKEN" },
  allowlist: [123],
  sandbox: "read-only",
};
it("validates strict configuration without exposing secret values", () => {
  expect(parseConfig(valid)).toMatchObject({
    timezone: "UTC",
    codex: { adapter: "protocol" },
  });
  for (const input of [
    { ...valid, mystery: "secret-value" },
    { ...valid, allowlist: [] },
    { ...valid, allowlist: [123, 456] },
    { ...valid, timezone: "wrong/timezone" },
    { ...valid, token: { env: "BAD-NAME" } },
    { ...valid, codex: { unexpected: true } },
  ]) {
    expect(() => parseConfig(input)).toThrow(ConfigurationError);
  }
  expect(redact("request bot123:secret and 123:secret")).toBe(
    "request bot<redacted> and <redacted>",
  );
  expect(noticeCredentials({ ...valid, unsupported: true })).toEqual({
    token: valid.token,
    allowlist: valid.allowlist,
  });
  // The error about a second user must still reach the first one in Telegram.
  expect(noticeCredentials({ ...valid, allowlist: [123, 456] })).toEqual({
    token: valid.token,
    allowlist: [123, 456],
  });
  expect(noticeCredentials(null)).toBeUndefined();
  expect(noticeCredentials({ token: {}, allowlist: [] })).toBeUndefined();
  expect(
    codexHome(
      parseConfig({ ...valid, codex: { home: "/tmp/custom-codex-home" } }),
    ),
  ).toBe("/tmp/custom-codex-home");
});
it("defaults the harness to codex and rejects an unknown harness", () => {
  // protects=an existing config defaults to Codex and unknown harness ids are refused; fails_when=the default is dropped or any string is accepted
  expect(parseConfig(valid).harness).toBe("codex");
  expect(parseConfig({ ...valid, harness: "codex" }).harness).toBe("codex");
  expect(parseConfig({ ...valid, harness: "agy" }).harness).toBe("agy");
  expect(() => parseConfig({ ...valid, harness: "unknown" })).toThrow(
    ConfigurationError,
  );
});
it("reads config and enforces private token files and environment validation", async () => {
  const root = await mkdtemp(join(tmpdir(), "thc-config-"));
  try {
    await mkdir(join(root, ".thc"));
    await writeFile(join(root, ".thc", "config.json"), JSON.stringify(valid));
    expect((await loadConfig(root)).sandbox).toBe("read-only");
    const path = join(root, "token");
    await writeFile(path, "123:abc\n", { mode: 0o600 });
    expect(await resolveToken({ file: "token" }, root)).toBe("123:abc");
    await chmod(path, 0o644);
    await expect(resolveToken({ file: path }, root)).rejects.toThrow("0600");
    expect(await resolveToken({ env: "TOKEN" }, root, { TOKEN: "1:a" })).toBe(
      "1:a",
    );
    await expect(resolveToken({ env: "TOKEN" }, root, {})).rejects.toThrow(
      "missing or invalid",
    );
    await expect(
      resolveToken({ env: "TOKEN" }, root, { TOKEN: "not-a-token" }),
    ).rejects.toThrow("missing or invalid");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("pairs the token and file identity when the configured path is replaced during resolution", async () => {
  const root = await mkdtemp(join(tmpdir(), "thc-token-identity-"));
  try {
    const path = join(root, "token");
    const originalValue = "123:original";
    const replacementValue = "123:replacement";
    await writeFile(path, originalValue, { mode: 0o600 });
    const original = await stat(path, { bigint: true });
    const { open: openFile } =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const file = await openFile(...args);
      await rename(path, join(root, "original"));
      await writeFile(path, replacementValue, { mode: 0o600 });
      return file;
    });
    const credentials = await resolveCredentials({ file: "token" }, root);
    expect(credentials.token).toBe(originalValue);
    expect(credentials.protectedFile).toEqual({
      path,
      original: { dev: original.dev, ino: original.ino },
    });
    expect(await resolveToken({ file: "token" }, root)).toBe(replacementValue);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
