import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  AgyAttachHandoff,
  agyAttachFile,
  processIdentity,
  readAgyAttach,
  requestAgyAttach,
  updateAgyAttach,
} from "../../src/core/agy-attach.js";
import { atomicJson } from "../../src/core/state.js";

let directory = "";
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = "";
});

function project(): string {
  directory = mkdtempSync(join(tmpdir(), "thc-agy-attach-"));
  mkdirSync(join(directory, ".thc"));
  return directory;
}

it("parks the bridge before the TUI and resumes it after a normal exit", async () => {
  const root = project();
  const parked = vi.fn(() => Promise.resolve(true));
  const resumed = vi.fn(() => Promise.resolve());
  const handoff = new AgyAttachHandoff(root, { park: parked, resume: resumed });
  const request = await requestAgyAttach(root, false);

  await handoff.tick();
  expect(parked).toHaveBeenCalledWith(false);
  expect((await readAgyAttach(root))?.phase).toBe("parked");

  const identity = await processIdentity(process.pid);
  if (!identity) throw new Error("Test process has no identity");
  await updateAgyAttach(root, request.id, "running", {
    ...identity,
    start: "previous-process",
  });
  await updateAgyAttach(root, request.id, "resume");
  await handoff.tick();

  expect(resumed).toHaveBeenCalledOnce();
  expect(await readAgyAttach(root)).toBeUndefined();
});

it("does not leave the bridge parked for a dead attached TUI", async () => {
  const root = project();
  const resumed = vi.fn(() => Promise.resolve());
  const handoff = new AgyAttachHandoff(root, {
    park: () => Promise.resolve(true),
    resume: resumed,
  });
  const request = await requestAgyAttach(root, false);
  await updateAgyAttach(root, request.id, "parked");
  await updateAgyAttach(root, request.id, "running", {
    pid: 999_999_999,
    start: "not-a-process",
  });

  await handoff.tick();

  expect(resumed).toHaveBeenCalledOnce();
  expect(await readAgyAttach(root)).toBeUndefined();
});

it("releases an engine pause when a requester dies before parking completes", async () => {
  const root = project();
  const resumed = vi.fn(() => Promise.resolve());
  const handoff = new AgyAttachHandoff(root, {
    park: () => Promise.resolve(false),
    resume: resumed,
  });
  const request = await requestAgyAttach(root, false);
  await atomicJson(join(root, ".thc", agyAttachFile), {
    ...request,
    requester: { pid: 999_999_999, start: "not-a-process" },
  });

  // protects=a requester that dies after a busy park attempt releases the engine pause; fails_when=queued work remains paused after the handoff file is cleared; no_claim=a real bridge process
  await handoff.tick();

  expect(resumed).toHaveBeenCalledOnce();
  expect(await readAgyAttach(root)).toBeUndefined();
});

it("restores a parked or running handoff without reopening ACP while an owner lives", async () => {
  const root = project();
  const park = vi.fn(() => Promise.resolve(true));
  const handoff = new AgyAttachHandoff(root, {
    park,
    resume: () => Promise.resolve(),
  });
  const request = await requestAgyAttach(root, false);
  await updateAgyAttach(root, request.id, "parked");

  await handoff.restore();
  expect(park).toHaveBeenCalledWith(false);
  expect((await readAgyAttach(root))?.phase).toBe("parked");

  await updateAgyAttach(root, request.id, "running", {
    pid: 999_999_999,
    start: "not-a-process",
  });
  await handoff.restore();
  expect((await readAgyAttach(root))?.phase).toBe("running");
});

it("keeps a live requested handoff for the post-start serialized park check", async () => {
  const root = project();
  const park = vi.fn(() => Promise.resolve(true));
  const handoff = new AgyAttachHandoff(root, {
    park,
    resume: () => Promise.resolve(),
  });
  const request = await requestAgyAttach(root, false);

  await handoff.restore();

  expect(park).not.toHaveBeenCalled();
  expect((await readAgyAttach(root))?.id).toBe(request.id);
  expect((await readAgyAttach(root))?.phase).toBe("requested");
});

it("restores a running handoff when only the recorded TUI remains alive", async () => {
  const root = project();
  const park = vi.fn(() => Promise.resolve(true));
  const handoff = new AgyAttachHandoff(root, {
    park,
    resume: () => Promise.resolve(),
  });
  const request = await requestAgyAttach(root, false);
  const tui = await processIdentity(process.pid);
  if (!tui) throw new Error("Test process has no identity");
  await atomicJson(join(root, ".thc", agyAttachFile), {
    ...request,
    phase: "running",
    requester: { pid: 999_999_999, start: "not-a-process" },
    tui,
  });

  await handoff.restore();

  // protects=a live TUI remains the exclusive writer even after its CLI requester exits; fails_when=restart changes running to resume while the TUI is alive; no_claim=real terminal launch
  expect(park).toHaveBeenCalledWith(false);
  expect((await readAgyAttach(root))?.phase).toBe("running");
});

it("resumes a dead parked handoff only after recovery confirms no owner remains", async () => {
  const root = project();
  const resumed = vi.fn(() => Promise.resolve());
  const handoff = new AgyAttachHandoff(root, {
    park: () => Promise.resolve(true),
    resume: resumed,
  });
  const request = await requestAgyAttach(root, false);
  await atomicJson(join(root, ".thc", agyAttachFile), {
    ...request,
    phase: "parked",
    requester: { pid: 999_999_999, start: "not-a-process" },
  });

  await handoff.restore();
  expect((await readAgyAttach(root))?.phase).toBe("resume");
  await handoff.tick();

  expect(resumed).toHaveBeenCalledOnce();
  expect(await readAgyAttach(root)).toBeUndefined();
});

it("keeps ACP closed when a finishing TUI is still alive", async () => {
  const root = project();
  const owner = await processIdentity(process.pid);
  if (!owner) throw new Error("Missing test process identity");
  const request = await requestAgyAttach(root, false);
  await updateAgyAttach(root, request.id, "parked");
  await updateAgyAttach(root, request.id, "running", owner);
  await updateAgyAttach(root, request.id, "resume");
  const resume = vi.fn(() => Promise.resolve());
  const park = vi.fn(() => Promise.resolve(false));
  const handoff = new AgyAttachHandoff(root, { park, resume });
  await expect(handoff.restore()).rejects.toThrow("may own the session");
  await handoff.tick();
  expect(resume).not.toHaveBeenCalled();
  expect((await readAgyAttach(root))?.phase).toBe("resume");
});

it("grants one concurrent requester ownership of the handoff", async () => {
  const root = project();
  const results = await Promise.allSettled([
    requestAgyAttach(root, false),
    requestAgyAttach(root, true),
  ]);
  const [winner] = results.filter((result) => result.status === "fulfilled");
  const [loser] = results.filter((result) => result.status === "rejected");
  expect(winner?.value).toEqual(await readAgyAttach(root));
  expect(loser?.reason).toEqual(
    Error("Another agy attach handoff is already in progress"),
  );
});

it("does not grant a terminal when its requester cancels while parking", async () => {
  const root = project();
  const request = await requestAgyAttach(root, false);
  const resume = vi.fn(() => Promise.resolve());
  const handoff = new AgyAttachHandoff(root, {
    park: async () => {
      await updateAgyAttach(root, request.id, "resume");
      return true;
    },
    resume,
  });

  await handoff.tick();
  expect((await readAgyAttach(root))?.phase).toBe("resume");
  await handoff.tick();
  expect(resume).toHaveBeenCalledOnce();
  expect(await readAgyAttach(root)).toBeUndefined();
});

it("preserves a replacement request while the bridge resumes a dead handoff", async () => {
  const root = project();
  const request = await requestAgyAttach(root, false);
  await atomicJson(join(root, ".thc", agyAttachFile), {
    ...request,
    phase: "resume",
    requester: { pid: 999_999_999, start: "not-a-process" },
  });
  const handoff = new AgyAttachHandoff(root, {
    park: () => Promise.resolve(true),
    resume: async () => {
      const next = await requestAgyAttach(root, true);
      expect(next.id).not.toBe(request.id);
    },
  });

  await handoff.tick();

  expect(await readAgyAttach(root)).toMatchObject({
    phase: "requested",
    now: true,
  });
});
