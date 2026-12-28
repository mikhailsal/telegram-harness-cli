import { catalog, withAgent } from "../channels/index.js";
import type { ChannelEvent } from "../channels/index.js";
import type { AdapterEvent } from "../adapters/contract.js";
import { ClaudeProcessCleanupError } from "../adapters/claudecode/process.js";
import { harnessDefinition } from "../harnesses/registry.js";
import type { Turn } from "../store/index.js";
import type { RuntimeContext } from "./context.js";
import { Commands } from "./commands.js";
import { confirmDeferredNew } from "./command-completions.js";
import {
  compactionExpected,
  forgetExpectedCompaction,
} from "./pending-compaction.js";
import { TurnStatuses } from "./status.js";
import { turnDraftId } from "./turn-draft.js";
import { steerTurn, submitTurn } from "./engine-submit.js";
import { settingsHeld } from "./harness-settings-runner.js";
import type { CommandDelivery } from "./commands.js";
import { AdapterEvents, activeTurn, queueRequestSummaries } from "./events.js";
import { withOwner } from "./request-owner.js";
import { recordReaction } from "./interactions.js";
import { interruptTurn } from "./interrupt.js";
import { answerQuestion } from "./question-answer.js";
import {
  collectMessages,
  consumeTurnInbox,
  decodeInbox,
  recordEvent,
  nextQueuedTurn,
} from "./queue.js";

const transientEvents = new Set<AdapterEvent["kind"]>([
  "approval-requested",
  "question-requested",
  "approval-resolved",
  "turn-error",
  "error",
  "progress",
]);
const requestEvents = new Set<AdapterEvent["kind"]>([
  "approval-requested",
  "question-requested",
]);
export interface EngineDelivery extends CommandDelivery {
  onSending?:
    ((turnId: string) => Promise<boolean> | Promise<void>) | undefined;
  onSendFailed?: ((turnId: string) => void) | undefined;
  onDelivered: ((turnId: string) => Promise<void>) | undefined;
  flush(): Promise<void>;
}
export class TurnEngine {
  private readonly ctx: RuntimeContext;
  private readonly delivery: EngineDelivery;
  private readonly commands: Commands;
  private readonly events: AdapterEvents;
  private readonly statuses: TurnStatuses;
  private chain: Promise<void> = Promise.resolve();
  private recoveryDeadline: number | undefined;
  private pausedForAttach = false;
  private readonly replayedRequests = new Set<string>();
  constructor(context: RuntimeContext, delivery: EngineDelivery) {
    this.ctx = context;
    this.statuses = new TurnStatuses(context);
    this.delivery = delivery;
    delivery.serialize = (action) =>
      this.serial(async () => {
        await action();
        await this.pump();
        this.statuses.refresh();
      });
    this.commands = new Commands(context, delivery);
    this.events = new AdapterEvents(context, delivery);
    delivery.onSending = (turnId) => this.statuses.pause(turnId);
    delivery.onSendFailed = (turnId) => {
      this.statuses.resumeUnsent(turnId);
    };
    delivery.onDelivered = async (turnId) => {
      await this.statuses.remove(turnId);
      await context.transient.removeKind("welcome");
    };
  }
  private serial<T>(action: () => Promise<T>): Promise<T> {
    const result = this.chain.then(action);
    this.chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  accept(events: ChannelEvent[], nextOffset: number): Promise<void> {
    return this.serial(async () => {
      for (const event of events) recordEvent(this.ctx, event);
      const previous = Number(
        this.ctx.store.getCursor("telegram-offset") ?? "0",
      );
      this.ctx.store.setCursor(
        "telegram-offset",
        String(Math.max(previous, nextOffset)),
      );
      await this.processInbox();
      await this.pump();
      this.statuses.refresh();
    });
  }
  /** `lost` ends the turns still open after the replay, before a new one. */
  recover(
    events: AdapterEvent[],
    lost: () => Iterable<AdapterEvent> = () => [],
  ): Promise<void> {
    return this.serial(async () => {
      // Not earlier: an action still in the queue would send a new turn first.
      this.ctx.adapterReady = true;
      this.replayedRequests.clear();
      for (const event of events) await this.apply(event);
      for (const event of lost()) await this.apply(event);
      forgetExpectedCompaction(this.ctx);
      await this.events.repairFollowups();
      const state = this.ctx.adapter.pendingState
        ? await this.ctx.adapter.pendingState()
        : "unknown";
      if (state === "none") {
        this.recoveryDeadline = undefined;
        await this.events.pending.recover(this.replayedRequests);
        queueRequestSummaries(this.ctx);
      } else if (this.ctx.store.listRequests(["pending", "answering"]).length) {
        this.recoveryDeadline = this.ctx.now().getTime() + 30000;
      }
      for (const turn of this.ctx.store.listTurns(["submitting"])) {
        if (turn.entityId === this.ctx.entityId)
          this.ctx.store.transitionTurn(turn.id, "submitting", "uncertain", {
            updatedAt: this.ctx.now().toISOString(),
          });
      }
      await this.processInbox();
      await this.pump();
      await this.statuses.cancelled();
      await this.delivery.flush();
      this.statuses.refresh();
    });
  }
  event(event: AdapterEvent): Promise<void> {
    if (event.kind === "request-refused") {
      this.ctx.log("adapter_request_refused", { method: event.text });
      return Promise.resolve();
    }
    return this.serial(async () => {
      await this.apply(event);
      await this.pump();
      this.statuses.refresh();
    });
  }
  private async applyOwned(event: AdapterEvent): Promise<void> {
    const owned = withOwner(this.ctx, event);
    if (owned) await this.events.apply(owned);
  }
  private async apply(event: AdapterEvent): Promise<void> {
    const session = this.ctx.store.getSession(this.ctx.sessionId);
    if (session && session.externalId !== event.sessionId) return;
    if (event.kind === "submit-auth-required") this.ctx.adapterReady = false;
    const durable = !transientEvents.has(event.kind);
    const key = `adapter-event/${event.sessionId}/${event.cursor}`;
    if (durable && this.ctx.store.getCursor(key)) return;
    await this.applyOwned(event);
    if (requestEvents.has(event.kind) && event.requestId)
      this.replayedRequests.add(event.requestId);
    queueRequestSummaries(this.ctx);
    this.statuses.event(event);
    if (this.ctx.adapterReady) this.ctx.persistAdapter();
    if (durable) {
      this.ctx.store.setCursor(key, "1");
      this.ctx.store.setCursor("adapter-cursor", event.cursor);
    }
    await this.delivery.flush();
  }

  tick(): Promise<void> {
    return this.serial(async () => {
      if (
        this.ctx.adapterReady &&
        this.recoveryDeadline !== undefined &&
        this.ctx.now().getTime() >= this.recoveryDeadline
      ) {
        await this.events.pending.recover(this.replayedRequests);
        this.recoveryDeadline = undefined;
        queueRequestSummaries(this.ctx);
      }
      if (this.ctx.adapterReady) this.failExpiredUncertain();
      await this.ctx.transient.sweep(this.ctx.now());
      if (this.ctx.adapterReady) await this.events.pending.tick();
      queueRequestSummaries(this.ctx);
      await this.processInbox();
      await this.pump();
      await this.statuses.cancelled();
      await this.delivery.flush();
      this.statuses.refresh();
    });
  }
  pauseForAttach(): Promise<boolean> {
    return this.serial(() => {
      this.pausedForAttach = true;
      return Promise.resolve(
        this.ctx.store.listTurns(["submitting", "active", "uncertain"])
          .length === 0 &&
          this.ctx.store.listRequests(["pending", "answering"]).length === 0,
      );
    });
  }
  resumeAfterAttach(): Promise<void> {
    return this.serial(() => {
      this.pausedForAttach = false;
      return Promise.resolve();
    });
  }
  private async processInbox(): Promise<void> {
    for (const row of this.ctx.store.listQueuedInbox()) {
      if (row.entityId !== this.ctx.entityId) continue;
      const event = decodeInbox(row);
      this.ctx.store.setCursor("chat-id", event.chatId);
      this.ctx.store.setCursor("user-id", event.userId);
      this.ctx.store.setCursor("language", event.language);
      if (event.kind === "message") {
        await this.ctx.transient.removeKind("command", event.chatId);
        if (await this.events.pending.textAnswer(event)) {
          this.ctx.store.consumeControl(event.updateId);
        } else collectMessages(this.ctx);
        continue;
      }
      if (event.kind === "command") {
        await this.processCommand(event);
      }
      if (event.kind === "decision") await this.decide(event);
      if (event.kind === "reaction") {
        recordReaction(this.ctx, event);
        continue;
      }
      if (event.kind === "generation-stopped") {
        await this.stopActive(event);
      }
      this.ctx.store.consumeControl(event.updateId);
    }
    collectMessages(this.ctx);
  }
  private async decide(
    event: Extract<ChannelEvent, { kind: "decision" }>,
  ): Promise<void> {
    if (
      !(await this.events.pending.decision(event)) &&
      !(await answerQuestion(this.ctx, event))
    )
      await this.commands.decision(event);
    queueRequestSummaries(this.ctx);
  }
  private async processCommand(
    event: Extract<ChannelEvent, { kind: "command" }>,
  ): Promise<void> {
    if (event.command === "stop") {
      await this.commands.run(event);
      await this.pump();
    }
    await this.ctx.transient.removeKind("command", event.chatId);
    if (event.command !== "stop") await this.commands.run(event);
    await this.statuses.cancelled();
  }
  private failExpiredUncertain(): void {
    for (const turn of this.ctx.store.listTurns(["uncertain"])) {
      if (turn.entityId !== this.ctx.entityId) continue;
      if (
        this.ctx.now().getTime() - Date.parse(turn.updatedAt) <
        this.ctx.config.submit_ack_timeout * 1000
      )
        continue;
      const language =
        this.ctx.store.getCursor("language") === "ru" ? "ru" : "en";
      const stopped = this.ctx.store.getCursor(`user-stop/${turn.id}`) === "1";
      if (
        this.delivery.finish(
          turn,
          stopped ? "cancelled" : "failed",
          stopped
            ? ""
            : withAgent(
                catalog[language].inputFailed,
                harnessDefinition(this.ctx.config).displayName,
              ),
          stopped ? { silent: true } : {},
        )
      )
        consumeTurnInbox(this.ctx, turn.id);
    }
  }
  private async stopActive(
    event: Extract<ChannelEvent, { kind: "generation-stopped" }>,
  ): Promise<void> {
    if (harnessDefinition(this.ctx.config).telegram.stopUnsupported) return;
    const turn = activeTurn(this.ctx);
    if (
      !turn ||
      turnDraftId(turn) !== event.messageId ||
      this.ctx.store.getCursor(`user-stop/${turn.id}`) === "1"
    )
      return;
    this.ctx.store.setCursor(`user-stop/${turn.id}`, "1");
    this.ctx.store.setCursor("stop-pending", "1");
    await this.pump();
    await this.statuses.cancelled();
  }
  private async settleStopped(active: Turn | undefined): Promise<boolean> {
    let interrupted = false;
    const moving = this.statuses.hasRelocations();
    if (
      active?.externalTurnId &&
      this.ctx.store.getCursor("stop-pending") === "1"
    ) {
      await this.interruptStoppedTurn(active, active.externalTurnId);
      this.ctx.store.setCursor("stop-pending", "0");
      interrupted = true;
    }
    return (
      !(await this.statuses.cancelled()) ||
      !(await this.statuses.relocate()) ||
      interrupted ||
      moving
    );
  }
  private async interruptStoppedTurn(
    turn: Turn,
    externalId: string,
  ): Promise<void> {
    try {
      await interruptTurn(this.ctx, turn.id, externalId);
    } catch (error) {
      if (!(error instanceof ClaudeProcessCleanupError)) throw error;
      const session = this.ctx.store.getSession(this.ctx.sessionId);
      // The worker's successful result can already be queued when stop fails.
      await this.apply({
        kind: "turn-completed",
        sessionId: session?.externalId ?? "",
        cursor: `${externalId}/stop-cleanup`,
        turnId: externalId,
        correlationId: turn.id,
        outcome: "interrupted",
        errorCode: "processCleanupFailed",
        diagnostics: { stage: "cleanup", precedingStage: "interrupt" },
      });
    }
  }
  private async pump(): Promise<void> {
    if (!this.ctx.adapterReady) {
      this.statuses.refresh();
      return;
    }
    if (await this.pendingSecretInterrupt()) return;
    const active = activeTurn(this.ctx);
    if (await this.settleStopped(active)) return;
    // Attaching stops new work and steer, but an already active turn must
    // still accept Telegram stop and secret-question safety interrupts.
    if (this.pausedForAttach) return;
    if (active) {
      if (this.ctx.store.getCursor(`user-stop/${active.id}`) !== "1")
        await steerTurn(this.ctx, this.statuses, active);
      return;
    }
    if (!compactionExpected(this.ctx)) await this.startQueuedTurn();
  }
  private async startQueuedTurn(): Promise<void> {
    if (this.ctx.store.getCursor("stop-pending") === "1")
      this.ctx.store.setCursor("stop-pending", "0");
    await confirmDeferredNew(this.ctx);
    const turn = settingsHeld(this.ctx) ? undefined : nextQueuedTurn(this.ctx);
    if (!turn) return;
    await submitTurn(this.ctx, this.statuses, turn);
    const started = activeTurn(this.ctx);
    if (started) await steerTurn(this.ctx, this.statuses, started);
  }
  private async pendingSecretInterrupt(): Promise<boolean> {
    for (const turn of this.ctx.store.listTurns(["failed"])) {
      const key = `secret-interrupt/${turn.id}`;
      const externalId = this.ctx.store.getCursor(key);
      // The adapter cannot reach a turn of an earlier session.
      if (!externalId || turn.sessionId !== this.ctx.sessionId) continue;
      try {
        await interruptTurn(this.ctx, turn.id, externalId);
        this.ctx.store.setCursor(key, "");
      } catch {
        this.ctx.log("secret_interrupt_failed", { code: "unconfirmed" });
        return true;
      }
    }
    return false;
  }
  close(): Promise<void> {
    return this.serial(async () => {
      await this.statuses.close();
    });
  }
}
