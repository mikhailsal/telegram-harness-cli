import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import { StateFile, atomicJson, readJson } from "../../src/core/state.ts";
it("serializes concurrent updates, recovers after failed mutation, and persists privately", async () => {
  const root = await mkdtemp(join(tmpdir(), "thc-state-"));
  const path = join(root, "nested", "state.json");
  try {
    const state = new StateFile(
      path,
      z.object({ count: z.number().int().nonnegative() }),
      { count: 0 },
    );
    expect(await state.read()).toEqual({ count: 0 });
    await Promise.all(
      Array.from({ length: 25 }, () =>
        state.update((current) => ({ count: current.count + 1 })),
      ),
    );
    await expect(state.update(() => ({ count: -1 }))).rejects.toThrow();
    expect(
      await state.update((current) => ({ count: current.count + 1 })),
    ).toEqual({ count: 26 });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ count: 26 });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await writeFile(path, "{broken");
    await expect(
      readJson(path, z.object({ count: z.number() }), { count: 0 }),
    ).rejects.toThrow();
    await atomicJson(path, { count: "invalid" });
    await expect(
      readJson(path, z.object({ count: z.number() }), { count: 0 }),
    ).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("treats unreadable state as missing and replaces it on the next change", async () => {
  const root = await mkdtemp(join(tmpdir(), "thc-state-"));
  const path = join(root, "state.json");
  const state = new StateFile(path, z.object({ count: z.number() }), {
    count: 0,
  });
  try {
    for (const broken of ["", "\u0000\u0000", "{broken", '{"count":"one"}']) {
      await writeFile(path, broken);
      expect(await state.read()).toEqual({ count: 0 });
    }
    await state.update((current) => ({ count: current.count + 1 }));
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ count: 1 });
    await rm(path);
    await mkdir(path);
    await expect(state.read()).rejects.toThrow("EISDIR");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("does not rewrite unchanged state", async () => {
  const root = await mkdtemp(join(tmpdir(), "thc-state-"));
  const path = join(root, "state.json");
  const state = new StateFile(path, z.object({ count: z.number() }), {
    count: 0,
  });
  try {
    await state.update(() => ({ count: 1 }));
    const before = (await stat(path)).ino;
    expect(await state.update((current) => current)).toEqual({ count: 1 });
    expect((await stat(path)).ino).toBe(before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
