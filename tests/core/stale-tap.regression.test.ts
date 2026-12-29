import { expect, it, vi } from "vitest";
import { message, setup } from "./continuation-fixture.js";

// Telegram refuses to answer a tap that waited too long, for example while the
// bridge was down. The tap then stayed first in the inbox for good.
it.each([
  ["an approval", "p:00000000-0000-4000-8000-000000000000:a"],
  ["a question", "aq:0123456789abcdef:0"],
  ["the mode", "mode:steer"],
  ["the format", "format:rich"],
  ["the model", "model:0"],
  ["the repair of the model", "recover"],
])(
  "handles later messages after a stale tap on %s that Telegram refuses to answer",
  async (_card, data) => {
    const { engine, store, context } = setup();
    const answer = vi
      .spyOn(context.channel, "answerCallback")
      .mockRejectedValue(new Error("query is too old"));
    try {
      await engine.accept(
        [
          {
            kind: "decision",
            updateId: 1,
            chatId: "1",
            userId: "1",
            messageId: 50,
            sentAt: "2026-11-15T07:36:34.000Z",
            language: "en",
            callbackId: "cb-1",
            data,
          },
          message(2, "next task"),
        ],
        3,
      );
      expect(answer).toHaveBeenCalledExactlyOnceWith(
        "cb-1",
        "Already resolved",
      );
      expect(store.getInbox(1)?.status).toBe("consumed");
      expect(store.listTurns(["active"])).toHaveLength(1);
    } finally {
      await engine.close();
      store.close();
    }
  },
);
