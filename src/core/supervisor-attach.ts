import type { RuntimeContext } from "./context.js";
import type { TurnEngine } from "./engine.js";
import { offlineAdapter } from "./runtime-util.js";
import { interruptTurn } from "./interrupt.js";

/** Serializes ACP opening with the exclusive Antigravity TUI handoff. */
export class SupervisorAttach {
  private readonly ctx: RuntimeContext;
  private readonly engine: TurnEngine;
  private parked = false;
  private connecting: Promise<void> | undefined;
  private parking: Promise<void> | undefined;
  constructor(ctx: RuntimeContext, engine: TurnEngine) {
    this.ctx = ctx;
    this.engine = engine;
  }
  get isParked(): boolean {
    return this.parked;
  }
  async open<T>(factory: () => Promise<T>): Promise<T | undefined> {
    while (this.parking) await this.parking;
    if (this.parked) return;
    const opening = factory();
    const settled = opening.catch(() => undefined).then(() => undefined);
    this.connecting = settled;
    return opening.finally(() => {
      if (this.connecting === settled) this.connecting = undefined;
    });
  }
  async park(now: boolean): Promise<boolean> {
    if (this.parking) {
      await this.parking;
      return this.parked;
    }
    let release: (() => void) | undefined;
    const parking = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.parking = parking;
    try {
      await this.connecting;
      if (!(await this.engine.pauseForAttach())) {
        if (now) await this.interruptActive();
        return false;
      }
      this.parked = true;
      this.ctx.adapterReady = false;
      const adapter = this.ctx.adapter;
      this.ctx.adapter = offlineAdapter();
      await adapter.close();
      return true;
    } finally {
      release?.();
      if (this.parking === parking) this.parking = undefined;
    }
  }
  async resume(): Promise<void> {
    await this.engine.resumeAfterAttach();
    this.parked = false;
  }
  private async interruptActive(): Promise<void> {
    for (const turn of this.ctx.store.listTurns([
      "submitting",
      "active",
      "uncertain",
    ])) {
      if (turn.externalTurnId)
        await interruptTurn(this.ctx, turn.id, turn.externalTurnId);
    }
  }
}
