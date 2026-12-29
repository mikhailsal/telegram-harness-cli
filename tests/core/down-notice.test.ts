import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { DownNotice } from "../../src/core/down-notice.ts";
it("persists intent before sending and does not send a duplicate after a crash", async () => {
  const root = await mkdtemp(join(tmpdir(), "thc-notice-"));
  const send = vi.fn().mockRejectedValueOnce(new Error("connection lost"));
  const api = { send, delete: vi.fn().mockResolvedValue(undefined) };
  try {
    const first = new DownNotice(root, api);
    await first.rememberLanguage("ru-RU");
    await expect(first.show("restart-1", "chat", "down")).rejects.toThrow(
      "connection lost",
    );
    const resumed = new DownNotice(root, api);
    expect(await resumed.language()).toBe("ru");
    await resumed.show("restart-1", "chat", "down");
    expect(send).toHaveBeenCalledTimes(1);
    await resumed.healthy();
    expect(await resumed.language()).toBe("ru");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("records and deletes the sent notice, retaining state after failed deletion", async () => {
  const root = await mkdtemp(join(tmpdir(), "thc-notice-"));
  const api = {
    send: vi.fn().mockResolvedValue(42),
    delete: vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(undefined),
  };
  try {
    const notice = new DownNotice(root, api);
    await notice.rememberLanguage("en-US");
    await notice.show("one", "chat", "down");
    await expect(notice.healthy()).rejects.toThrow("offline");
    await notice.healthy();
    expect(api.delete).toHaveBeenCalledTimes(2);
    expect(await notice.language()).toBe("en");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("replaces an earlier notice about something else", async () => {
  const root = await mkdtemp(join(tmpdir(), "thc-notice-"));
  const api = {
    send: vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2),
    delete: vi.fn().mockRejectedValueOnce(new Error("already gone")),
  };
  try {
    const notice = new DownNotice(root, api);
    await notice.show("startup", "chat", "down");
    await notice.show("blocked", "chat", "mode");
    expect(api.delete.mock.calls).toEqual([["chat", 1]]);
    expect(api.delete.mock.invocationCallOrder[0]).toBeGreaterThan(
      api.send.mock.invocationCallOrder[1] ?? Infinity,
    );
    await notice.healthy();
    expect(api.delete).toHaveBeenLastCalledWith("chat", 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("removes a late notice after recovery during an in-flight send", async () => {
  const root = await mkdtemp(join(tmpdir(), "thc-notice-"));
  let finish: ((id: number) => void) | undefined;
  const api = {
    send: vi.fn(
      () =>
        new Promise<number>((resolve) => {
          finish = resolve;
        }),
    ),
    delete: vi.fn().mockResolvedValue(undefined),
  };
  try {
    const notice = new DownNotice(root, api);
    const pending = notice.show("old", "chat", "down");
    await vi.waitFor(() => {
      expect(finish).toBeDefined();
    });
    await notice.healthy();
    finish?.(17);
    await pending;
    expect(api.delete).toHaveBeenCalledWith("chat", 17);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("starts from a corrupt file and leaves an unchanged one alone", async () => {
  const root = await mkdtemp(join(tmpdir(), "thc-notice-"));
  const path = join(root, ".thc", "down-notice.json");
  const api = { send: vi.fn().mockResolvedValue(7), delete: vi.fn() };
  try {
    await mkdir(join(root, ".thc"));
    await writeFile(path, Buffer.from("ffd8ffe000104a46494600010101", "hex"));
    const notice = new DownNotice(root, api);
    expect(await notice.language()).toBeUndefined();
    await notice.healthy();
    await notice.rememberLanguage("ru");
    expect(await notice.language()).toBe("ru");
    const before = (await stat(path)).ino;
    await notice.healthy();
    await notice.rememberLanguage("ru-RU");
    expect((await stat(path)).ino).toBe(before);
    expect(api.delete).not.toHaveBeenCalled();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
