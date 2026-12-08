import { expect, it } from "vitest";
import { setup } from "./delivery-fixture.js";

it("counts only a fresh Telegram turn in the active session for first-answer readiness", async () => {
  const t = setup();
  const startedAt = "2026-10-31T12:00:00.000Z";
  for (const id of ["previous", "current"]) {
    t.store.putSession({
      id,
      entityId: "e",
      harness: "claudecode-print",
      externalId: id,
      startedAt,
      endedAt: null,
    });
  }
  t.store.setCursor("active-session", "current");
  const backlog = t.turn("backlog", "telegram", "current");
  expect(t.delivery.finish(backlog, "completed", "answer")).toBe(true);

  t.advance(1000);
  t.store.setCursor("first-answer-since", "2026-10-31T12:00:01.000Z");
  const terminal = t.turn("terminal", "terminal", "current");
  const prior = t.turn("prior", "telegram", "previous");
  expect(t.delivery.finish(terminal, "completed", "answer")).toBe(true);
  expect(t.delivery.finish(prior, "completed", "answer")).toBe(true);
  await t.delivery.flush();
  expect(t.store.listOutbox(["sent"])).toHaveLength(3);
  expect(t.store.getCursor("first-delivery-at")).toBeUndefined();

  t.advance(1000);
  const fresh = t.turn("fresh", "telegram", "current");
  expect(t.delivery.finish(fresh, "completed", "answer")).toBe(true);
  await t.delivery.flush();
  expect(t.store.getCursor("first-delivery-at")).toBe(
    "2026-10-31T12:00:02.000Z",
  );
});
