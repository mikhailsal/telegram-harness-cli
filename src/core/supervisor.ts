import { randomUUID } from "node:crypto";
import type { HarnessAdapter } from "../adapters/contract.js";
import { catalog, transientIntent } from "../channels/index.js";
import type { HarnessDefinition } from "../harnesses/contract.js";
import { harnessDefinition } from "../harnesses/registry.js";
import type { RuntimeContext } from "./context.js";
import type { TurnEngine } from "./engine.js";
import { sendWelcome } from "./runtime-poll.js";
import { delay, stopped, untilAbort } from "./runtime-util.js";
import { offlineAdapter } from "./runtime-util.js";

export type AdapterFactory = (
  context: RuntimeContext,
) => Promise<HarnessAdapter>;
export interface SupervisorOptions {
  factory: AdapterFactory;
  freshFactory: AdapterFactory;
  startDaemon: () => Promise<void>;
}
export class Supervisor {
  private readonly ctx: RuntimeContext;
  private readonly engine: TurnEngine;
  private readonly options: SupervisorOptions;
  private attachParked = false;
  private resumeAttach: (() => void) | undefined;
  constructor(
    ctx: RuntimeContext,
    engine: TurnEngine,
    options: SupervisorOptions,
  ) {
    this.ctx = ctx;
    this.engine = engine;
    this.options = options;
  }
  private get harness(): HarnessDefinition {
    return harnessDefinition(this.ctx.config);
  }
  private async activate(
    adapter: HarnessAdapter,
    previousSessionId?: string,
    rotationUpdateId?: number,
  ): Promise<void> {
    const session = await adapter.newSession();
    if (stopped(this.ctx.signal))
      throw new Error("Runtime stopped while creating a session");
    const now = this.ctx.now().toISOString();
    const id = randomUUID();
    const row = {
      id,
      entityId: this.ctx.entityId,
      harness: this.harness.sessionKind(this.ctx.config),
      externalId: session.id,
      startedAt: now,
      endedAt: null,
    };
    if (
      !this.ctx.store.activateSession(
        row,
        this.harness.describe(adapter, session.id),
        previousSessionId,
        session.cursor ?? "",
        rotationUpdateId,
      )
    )
      throw new Error("Session activation lost its expected state");
    this.ctx.sessionId = id;
  }
  private async connect(): Promise<HarnessAdapter> {
    let adapter = await this.options.factory(this.ctx);
    if (stopped(this.ctx.signal)) {
      await adapter.close();
      throw new Error("Runtime stopped");
    }
    this.ctx.adapter = adapter;
    const descriptor = this.ctx.store.getCursor("adapter-descriptor");
    const restored = descriptor
      ? await this.restoreOrReplace(adapter, descriptor)
      : { adapter, replay: await this.startFresh(adapter) };
    adapter = restored.adapter;
    const replay = restored.replay;
    if (stopped(this.ctx.signal)) throw new Error("Runtime stopped");
    await sendWelcome(this.ctx);
    if (stopped(this.ctx.signal)) throw new Error("Runtime stopped");
    this.ctx.adapterReady = true;
    await this.engine.recover(replay);
    if (stopped(this.ctx.signal)) throw new Error("Runtime stopped");
    if (this.ctx.store.getCursor("poll-conflict") !== "1")
      await this.ctx.notice.healthy().catch(() => undefined);
    this.ctx.store.setCursor("runtime-ready", this.ctx.now().toISOString());
    return adapter;
  }
  private async startFresh(
    adapter: HarnessAdapter,
  ): Promise<import("../adapters/contract.js").AdapterEvent[]> {
    if (
      this.ctx.store.getCursor("active-session") ||
      this.ctx.store.listTurns(["submitting", "active", "uncertain"]).length
    )
      throw new Error("Unresolved state requires the saved adapter descriptor");
    await this.activate(adapter);
    return [];
  }
  private async restore(
    adapter: HarnessAdapter,
    descriptor: string,
  ): Promise<import("../adapters/contract.js").AdapterEvent[]> {
    const id = this.ctx.store.getCursor("active-session");
    const session = id ? this.ctx.store.getSession(id) : undefined;
    if (session?.endedAt !== null)
      throw new Error("Saved adapter session is missing or closed");
    if (session.externalId !== this.harness.externalId(descriptor))
      throw new Error("Saved adapter session identity does not match");
    this.ctx.sessionId = session.id;
    const cursor = this.ctx.store.getCursor("adapter-cursor");
    return adapter.reconcile(cursor === "" ? undefined : cursor);
  }
  private sessionLost(error: unknown): boolean {
    const session = this.ctx.store.getSession(this.ctx.sessionId);
    return (
      session !== undefined &&
      this.harness.sessionLost(error, session.externalId, this.ctx.config)
    );
  }
  private canReplaceIdle(): boolean {
    return (
      this.ctx.store.listTurns(["submitting", "active", "uncertain"]).length ===
        0 && this.ctx.store.listRequests(["pending", "answering"]).length === 0
    );
  }
  private hasMaterializedHistory(): boolean {
    return this.ctx.store
      .listTurns(["completed"])
      .some(
        (turn) =>
          turn.sessionId === this.ctx.sessionId && turn.externalTurnId !== null,
      );
  }
  private canInterruptLostTurns(): boolean {
    const now = this.ctx.now().getTime();
    return this.ctx.store
      .listTurns(["submitting", "active", "uncertain"])
      .every((turn) => {
        if (turn.sessionId !== this.ctx.sessionId) return false;
        const updated = Date.parse(turn.updatedAt);
        return !(
          (turn.status === "submitting" || turn.status === "uncertain") &&
          (!Number.isFinite(updated) || now - updated < 30000)
        );
      });
  }
  private async interruptLostTurns(): Promise<void> {
    const session = this.ctx.store.getSession(this.ctx.sessionId);
    if (!session) throw new Error("Saved adapter session is missing");
    for (const turn of this.ctx.store.listTurns([
      "submitting",
      "active",
      "uncertain",
    ])) {
      if (turn.sessionId !== session.id) continue;
      await this.engine.event({
        kind: "turn-completed",
        sessionId: session.externalId,
        cursor: `lost/${turn.id}`,
        correlationId: turn.id,
        outcome: "interrupted",
      });
    }
  }
  private async restoreOrReplace(
    adapter: HarnessAdapter,
    descriptor: string,
  ): Promise<{
    adapter: HarnessAdapter;
    replay: import("../adapters/contract.js").AdapterEvent[];
  }> {
    try {
      const replay = await this.restore(adapter, descriptor);
      if (
        this.harness.restartPolicy === "resume-interrupted" &&
        (await adapter.pendingState?.()) === "none"
      )
        await this.interruptLostTurns();
      return { adapter, replay };
    } catch (error) {
      if (!this.sessionLost(error)) throw error;
      await this.clearLostTurns(error);
      const prior = this.ctx.sessionId;
      const replacement = await this.options.freshFactory(this.ctx);
      try {
        await this.activate(replacement, this.ctx.sessionId);
      } catch (failure) {
        await replacement.close();
        throw failure;
      }
      this.ctx.adapter = replacement;
      await adapter.close().catch(() => undefined);
      if (this.ctx.config.harness === "agy")
        await this.noticeSessionLost(prior);
      return { adapter: replacement, replay: [] };
    }
  }
  private async clearLostTurns(error: unknown): Promise<void> {
    if (this.canReplaceIdle()) return;
    if (
      this.harness.restartPolicy !== "resume-interrupted" &&
      (!this.hasMaterializedHistory() || !this.canInterruptLostTurns())
    )
      throw error;
    await this.interruptLostTurns();
    if (!this.canReplaceIdle()) throw error;
  }
  private async noticeSessionLost(prior: string): Promise<void> {
    const { store, config } = this.ctx;
    const language = store.getCursor("language") === "ru" ? "ru" : "en";
    const chat = store.getCursor("chat-id") ?? String(config.allowlist[0]);
    await this.ctx.transient
      .send(
        transientIntent(
          `session-replaced/${prior}`,
          "command",
          chat,
          this.ctx.now(),
        ),
        catalog[language].agySessionLost,
      )
      .catch(() => undefined);
  }
  private async observe(adapter: HarnessAdapter): Promise<void> {
    const iterator = adapter.observe()[Symbol.asyncIterator]();
    try {
      while (!stopped(this.ctx.signal) && this.ctx.adapter === adapter) {
        const item = await untilAbort(iterator.next(), this.ctx.signal);
        if (!item || item.done || this.ctx.adapter !== adapter) return;
        if (item.value.kind === "error") {
          this.ctx.adapterReady = false;
          await this.engine.event(item.value);
          throw new Error(
            item.value.errorCode === "authenticationRequired"
              ? "Adapter authentication required"
              : "Adapter connection lost",
          );
        }
        await this.engine.event(item.value);
      }
    } finally {
      if (stopped(this.ctx.signal) && iterator.return)
        void iterator.return().catch(() => undefined);
    }
  }
  private async observeActive(
    adapter: HarnessAdapter,
  ): Promise<HarnessAdapter | undefined> {
    await this.observe(adapter);
    if (this.ctx.adapter !== adapter) return this.ctx.adapter;
    if (!stopped(this.ctx.signal)) throw new Error("Adapter connection ended");
  }
  async run(): Promise<void> {
    let wait = 1000;
    let nextAdapter: HarnessAdapter | undefined;
    while (!stopped(this.ctx.signal)) {
      if (this.attachParked) {
        nextAdapter = undefined;
        await untilAbort(
          new Promise<void>((resolve) => {
            this.resumeAttach = resolve;
            if (!this.attachParked) resolve();
          }),
          this.ctx.signal,
        );
        continue;
      }
      let adapter: HarnessAdapter | undefined;
      try {
        adapter =
          nextAdapter ?? (await untilAbort(this.connect(), this.ctx.signal));
        nextAdapter = undefined;
        if (!adapter) return;
        wait = 1000;
        nextAdapter = await this.observeActive(adapter);
        if (nextAdapter) continue;
      } catch (error) {
        if (await this.disconnected(adapter, error)) {
          nextAdapter = this.ctx.adapter;
          continue;
        }
      } finally {
        await this.closeFailed(adapter);
      }
      if (!stopped(this.ctx.signal)) await delay(wait, this.ctx.signal);
      wait = Math.min(wait * 2, 60000);
    }
  }
  async parkForAttach(now: boolean): Promise<boolean> {
    const idle = await this.engine.pauseForAttach();
    if (!idle) {
      if (now) {
        for (const turn of this.ctx.store.listTurns([
          "submitting",
          "active",
          "uncertain",
        ])) {
          if (turn.externalTurnId)
            await this.ctx.adapter.interrupt(turn.externalTurnId);
        }
      }
      return false;
    }
    this.attachParked = true;
    this.ctx.adapterReady = false;
    const adapter = this.ctx.adapter;
    this.ctx.adapter = offlineAdapter();
    await adapter.close();
    return true;
  }
  async resumeAfterAttach(): Promise<void> {
    await this.engine.resumeAfterAttach();
    this.attachParked = false;
    this.resumeAttach?.();
    this.resumeAttach = undefined;
  }
  private async closeFailed(
    adapter: HarnessAdapter | undefined,
  ): Promise<void> {
    if (adapter && this.ctx.adapter === adapter && !this.ctx.adapterReady)
      await adapter.close().catch(() => undefined);
  }
  private async disconnected(
    adapter: HarnessAdapter | undefined,
    error: unknown,
  ): Promise<boolean> {
    if (adapter && this.ctx.adapter !== adapter) return true;
    this.ctx.adapterReady = false;
    this.ctx.log("adapter.disconnected");
    await this.notifyAuth(error);
    if (!adapter) await this.ctx.adapter.close().catch(() => undefined);
    if (
      !stopped(this.ctx.signal) &&
      this.harness.mayStartService(error, this.ctx.config)
    )
      await untilAbort(
        this.options.startDaemon().catch(() => undefined),
        this.ctx.signal,
      );
    return false;
  }
  private async notifyAuth(error: unknown): Promise<void> {
    if (!(error instanceof Error) || stopped(this.ctx.signal)) return;
    const auth = /login|auth/i.test(error.message);
    const unavailable = this.harness.serviceDown(error, this.ctx.config);
    if (!auth && !unavailable) return;
    const language =
      this.ctx.store.getCursor("language") === "ru" ? "ru" : "en";
    const chat =
      this.ctx.store.getCursor("chat-id") ??
      String(this.ctx.config.allowlist[0]);
    const login = this.harness.loginCommand?.(this.ctx.config);
    const message =
      auth && login
        ? `${this.harness.displayName}: ${login}`
        : auth
          ? catalog[language].loginNeeded
          : catalog[language].down;
    await this.ctx.notice
      .show("startup/startup", chat, message)
      .catch(() => undefined);
  }
  async rotate(updateId?: number): Promise<void> {
    if (
      updateId !== undefined &&
      this.ctx.store.getCursor(`new-completed/${String(updateId)}`)
    )
      return;
    const prior = this.ctx.adapter;
    if (
      this.ctx.store.listTurns(["submitting", "active", "uncertain"]).length ||
      this.ctx.store.listRequests(["pending", "answering"]).length
    )
      throw new Error("Cannot rotate an active session");
    const next = await this.options.freshFactory(this.ctx);
    try {
      await this.activate(next, this.ctx.sessionId, updateId);
    } catch (error) {
      await this.harness.terminate(next).catch(() => undefined);
      await next.close();
      throw error;
    }
    this.ctx.adapter = next;
    this.ctx.adapterReady = true;
    await this.harness.terminate(prior).catch(() => {
      this.ctx.log("adapter.previous-session-cleanup-failed");
    });
    await prior.close().catch(() => undefined);
  }
}
