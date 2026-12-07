import {
  link,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { renderOutgoing } from "../../src/channels/index.js";
import { resolveCredentials } from "../../src/core/config.js";
import { setup } from "./delivery-fixture.js";

it("atomically finalizes inbox and delivers ordered chunks with one reply and one sound", async () => {
  const t = setup(),
    turn = t.turn("turn");
  t.store.recordInbox({
    updateId: 1,
    entityId: "e",
    chatId: "1",
    userId: "1",
    receivedAt: turn.createdAt,
    payload: "{}",
  });
  t.store.assignInbox(1, turn.id);
  const onDelivered = vi.fn().mockResolvedValue(undefined);
  t.delivery.onDelivered = onDelivered;
  expect(
    t.delivery.finish(
      turn,
      "completed",
      `${"a".repeat(20000)}\n\n${"b".repeat(20000)}`,
      { replyToMessageId: 22 },
    ),
  ).toBe(true);
  expect(t.store.getInbox(1)?.status).toBe("consumed");
  await t.delivery.flush();
  expect(t.calls).toHaveLength(2);
  expect(t.calls[0]?.body.disable_notification).toBe(false);
  expect(t.calls[1]?.body.disable_notification).toBe(true);
  expect(t.calls[0]?.body.reply_parameters).toEqual({
    message_id: 22,
    allow_sending_without_reply: true,
  });
  expect(t.calls[1]?.body.reply_parameters).toBeUndefined();
  expect(t.store.messagesForTurn(turn.id)).toHaveLength(2);
  expect(onDelivered).toHaveBeenCalledOnce();
  expect(t.store.getCursor("first-delivery-at")).toBe(
    "2026-10-31T12:00:00.000Z",
  );
  expect(t.delivery.finish(turn, "completed", "again")).toBe(false);
});
it("never persists or sends hidden text, warns for unclosed markup, and renders empty non-Telegram answers", async () => {
  const t = setup(),
    turn = t.turn("hidden", "terminal");
  t.delivery.finish(turn, "completed", "🖥 <internal-note>secret");
  expect(t.store.getTurn(turn.id)?.result).toBe("🖥 ✓ Done, no text response");
  expect(t.store.getCursor("markup-warnings")).toBe("1");
  expect(JSON.stringify(t.store.listOutbox(["pending"]))).not.toContain(
    "secret",
  );
  await t.delivery.flush();
  expect(JSON.stringify(t.calls)).not.toContain("secret");
  expect(JSON.stringify(t.store.messagesForTurn(turn.id))).not.toContain(
    "secret",
  );
  expect(JSON.stringify(t.log.mock.calls)).not.toContain("secret");
});
it("persists interim user and system messages without firing final delivery hooks", async () => {
  const t = setup(),
    turn = t.turn("interim");
  const onDelivered = vi.fn().mockResolvedValue(undefined);
  t.delivery.onDelivered = onDelivered;
  for (const [chunk, author] of [
    [-2, "user"],
    [-1, "system"],
  ] as const)
    t.store.enqueueOutbox({
      id: `i${String(chunk)}`,
      turnId: turn.id,
      chunk,
      chatId: "1",
      text: author,
      payload: JSON.stringify({
        kind: "message",
        text: author,
        plain: author,
        author,
      }),
      createdAt: turn.createdAt,
    });
  await t.delivery.flush();
  expect(
    t.store
      .messagesForTurn(turn.id)
      .map((m) => m.author)
      .sort(),
  ).toEqual(["system", "user"]);
  expect(t.store.getCursor("first-delivery-at")).toBeUndefined();
  expect(onDelivered).not.toHaveBeenCalled();
  t.delivery.finish(turn, "completed", "done");
  await t.delivery.flush();
  expect(onDelivered).toHaveBeenCalledOnce();
});
it("retries temporary failures at one second without leaking errors or blocking other turns", async () => {
  const t = setup(),
    first = t.turn("first"),
    second = t.turn("second");
  t.delivery.finish(first, "completed", "answer");
  t.delivery.finish(second, "completed", "next");
  t.failures.push({ code: 500, description: "private tool SECRET" });
  await t.delivery.flush();
  expect(t.store.getOutbox("first/0")).toMatchObject({
    status: "pending",
    error: "server",
    nextAttemptAt: "2026-10-31T12:00:01.000Z",
  });
  expect(t.store.getOutbox("second/0")?.status).toBe("sent");
  expect(JSON.stringify(t.log.mock.calls)).not.toContain("SECRET");
  t.advance(1000);
  await t.delivery.flush();
  expect(t.store.getOutbox("first/0")?.status).toBe("sent");
});

it("uses the complete rich-to-plain-to-document fallback ladder on 400", async () => {
  const t = setup(),
    turn = t.turn("fallback");
  t.delivery.finish(turn, "completed", "**answer**");
  t.failures.push({ code: 400 }, { code: 400 });
  await t.delivery.flush();
  expect(t.calls.map((call) => call.method)).toEqual([
    "sendRichMessage",
    "sendMessage",
    "sendDocument",
  ]);
  expect(t.store.getOutbox("fallback/0")?.status).toBe("sent");
  expect(t.store.messagesForTurn(turn.id)[0]?.text).toBe("**answer**");
});
it("marks forbidden deliveries permanently, permits later turns, and requeues only once", async () => {
  const t = setup(),
    first = t.turn("a"),
    second = t.turn("b");
  t.delivery.finish(first, "completed", "first");
  t.delivery.finish(second, "completed", "second");
  t.failures.push({ code: 403, description: "sensitive" });
  await t.delivery.flush();
  expect(t.store.getOutbox("a/0")).toMatchObject({
    status: "failed",
    error: "forbidden",
  });
  expect(t.store.getOutbox("b/0")?.status).toBe("sent");
  expect(t.store.retryFailed()).toBe(1);
  t.failures.push({ code: 403 });
  await t.delivery.flush();
  expect(t.store.retryFailed()).toBe(0);
  expect(JSON.stringify(t.log.mock.calls)).not.toContain("sensitive");
});
it("persists retry_after and blocks only later chunks of the same answer", async () => {
  const t = setup(),
    first = t.turn("a"),
    second = t.turn("b");
  t.delivery.finish(
    first,
    "completed",
    `${"a".repeat(20000)}\n\n${"b".repeat(20000)}`,
  );
  t.delivery.finish(second, "completed", "independent");
  t.failures.push({ code: 429, after: 7 });
  await t.delivery.flush();
  expect(t.store.getOutbox("a/0")?.nextAttemptAt).toBe(
    "2026-10-31T12:00:07.000Z",
  );
  expect(t.store.getOutbox("a/1")?.status).toBe("pending");
  expect(t.store.getOutbox("b/0")?.status).toBe("sent");
  t.advance(7000);
  await t.delivery.flush();
  expect(t.store.getOutbox("a/1")?.status).toBe("sent");
});
it("recovers an ambiguous send and records possible duplication in history", async () => {
  const t = setup(),
    turn = t.turn("crash");
  t.delivery.finish(turn, "completed", "answer");
  expect(t.store.beginSend("crash/0", turn.createdAt)).toBe(true);
  expect(t.store.recoverSending()).toBe(1);
  await t.delivery.flush();
  expect(t.store.getOutbox("crash/0")).toMatchObject({
    status: "sent",
    possiblyDuplicated: true,
  });
  expect(t.store.messagesForTurn(turn.id)[0]?.possiblyDuplicated).toBe(true);
});
it("fails malformed persisted payload safely and continues with other turns", async () => {
  const t = setup(),
    turn = t.turn("bad"),
    other = t.turn("good");
  t.store.enqueueOutbox({
    id: "bad/0",
    turnId: turn.id,
    chunk: 0,
    chatId: "1",
    text: "",
    payload: "{secret",
    createdAt: turn.createdAt,
  });
  t.delivery.finish(other, "completed", "good");
  await t.delivery.flush();
  expect(t.store.getOutbox("bad/0")).toMatchObject({
    status: "failed",
    error: "invalid-payload",
  });
  expect(t.store.getOutbox("good/0")?.status).toBe("sent");
  expect(JSON.stringify(t.log.mock.calls)).not.toContain("secret");
});

function recoverAttachment(t: ReturnType<typeof setup>, directory: string) {
  const recovered = t.turn("recovered-media");
  const attachment = renderOutgoing(
    "[Alias](alias.txt)",
    [],
    directory,
  ).chunks.find((chunk) => chunk.kind === "document");
  if (!attachment) throw new Error("Missing persisted attachment fixture");
  t.store.enqueueOutbox({
    id: "recovered-media/0",
    turnId: recovered.id,
    chunk: 0,
    chatId: "1",
    text: attachment.text,
    payload: JSON.stringify(attachment),
    createdAt: recovered.createdAt,
  });
  expect(t.store.beginSend("recovered-media/0", recovered.createdAt)).toBe(
    true,
  );
  expect(t.store.recoverSending()).toBe(1);
}

it("blocks the configured credential file in fresh and recovered attachments", async () => {
  const directory = await mkdtemp(join(tmpdir(), "thc-protected-media-"));
  try {
    const credential = join(directory, "private.txt");
    await writeFile(credential, "123:fixture", { mode: 0o600 });
    await symlink("private.txt", join(directory, "configured-token"));
    await link(credential, join(directory, "alias.txt"));
    await writeFile(join(directory, "report.txt"), "ordinary report");

    const { protectedFile } = await resolveCredentials(
      { file: "configured-token" },
      directory,
    );
    const t = setup(directory, protectedFile);
    t.delivery.finish(
      t.turn("fresh-media"),
      "completed",
      "[Private](private.txt) [Alias](alias.txt) [Report](report.txt)",
    );
    const fresh = t.store.listOutbox(["pending"]);
    expect(fresh).toHaveLength(2);
    expect(
      fresh.map((row) => JSON.parse(row.payload ?? "null") as unknown),
    ).toEqual([
      expect.objectContaining({ kind: "message" }),
      expect.objectContaining({ kind: "document", fileName: "report.txt" }),
    ]);

    recoverAttachment(t, directory);
    await t.delivery.flush();

    expect(t.calls.map((call) => call.method)).toEqual([
      "sendRichMessage",
      "sendDocument",
    ]);
    expect(t.store.getOutbox("recovered-media/0")).toMatchObject({
      status: "failed",
      error: "other",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("blocks attachments while the credential path is missing and protects the original and replacement files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "thc-rotated-token-"));
  try {
    const credential = join(directory, "configured-token");
    await writeFile(credential, "123:original", { mode: 0o600 });
    await writeFile(join(directory, "report.txt"), "ordinary report");
    const { protectedFile } = await resolveCredentials(
      { file: "configured-token" },
      directory,
    );
    const t = setup(directory, protectedFile);
    const report = "[Report](report.txt)";
    t.delivery.finish(t.turn("queued-media"), "completed", report);

    await rename(credential, join(directory, "retained.txt"));
    t.delivery.finish(t.turn("missing-token"), "completed", report);
    await t.delivery.flush();
    expect(t.store.getOutbox("queued-media/1")?.status).toBe("failed");
    expect(t.store.getOutbox("missing-token/1")).toBeUndefined();
    expect(t.calls.every((call) => call.method === "sendRichMessage")).toBe(
      true,
    );

    await writeFile(credential, "replacement fixture credential", {
      mode: 0o600,
    });
    await link(credential, join(directory, "replacement.txt"));
    t.delivery.finish(
      t.turn("rotated-token"),
      "completed",
      `[Retained](retained.txt) [Replacement](replacement.txt) ${report}`,
    );
    expect(t.store.getOutbox("rotated-token/1")?.payload).toContain(
      "report.txt",
    );
    expect(t.store.getOutbox("rotated-token/2")).toBeUndefined();
    await t.delivery.flush();
    expect(t.store.getOutbox("rotated-token/1")?.status).toBe("sent");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// Value: protects=readiness only after full delivery; fails_when=a partial reply marks the bridge ready; why_new=the completion hook alone does not check readiness; seam=none
it("keeps delivered chunks and completes only after a later chunk succeeds", async () => {
  const t = setup(),
    turn = t.turn("partial");
  const onDelivered = vi.fn().mockResolvedValue(undefined);
  t.delivery.onDelivered = onDelivered;
  t.delivery.finish(
    turn,
    "completed",
    `${"a".repeat(20000)}\n\n${"b".repeat(20000)}`,
  );
  t.failures.push({ code: 0 }, { code: 500 }, { code: 500 });
  await t.delivery.flush();
  expect(t.store.getOutbox("partial/0")?.status).toBe("sent");
  expect(t.store.getOutbox("partial/1")?.nextAttemptAt).toBe(
    "2026-10-31T12:00:01.000Z",
  );
  expect(onDelivered).not.toHaveBeenCalled();
  expect(t.store.getCursor("first-delivery-at")).toBeUndefined();
  t.advance(1000);
  await t.delivery.flush();
  expect(t.store.getOutbox("partial/1")?.nextAttemptAt).toBe(
    "2026-10-31T12:00:03.000Z",
  );
  t.advance(2000);
  await t.delivery.flush();
  expect(onDelivered).toHaveBeenCalledOnce();
  expect(t.store.getCursor("first-delivery-at")).toBeTruthy();
  expect(t.store.messagesForTurn(turn.id)).toHaveLength(2);
  expect(t.calls).toHaveLength(4);
});

it("counts the first fully delivered successful answer after an earlier failure", async () => {
  const t = setup();
  const failed = t.turn("failed-first");
  const delivered = vi.fn().mockResolvedValue(undefined);
  t.delivery.onDelivered = delivered;
  t.delivery.finish(failed, "failed", "provider authentication failed");
  await t.delivery.flush();
  expect(t.store.getCursor("first-delivery-at")).toBeUndefined();
  expect(delivered).toHaveBeenCalledWith(failed.id);

  const success = t.turn("successful-next");
  t.delivery.finish(success, "completed", "answer");
  await t.delivery.flush();
  expect(t.store.getCursor("first-delivery-at")).toBeTruthy();
  expect(delivered).toHaveBeenCalledWith(success.id);
});
