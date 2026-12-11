import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  UnsupportedCapabilityError,
  type AdapterCapability,
  type AdapterEvent,
  type AdapterInput,
  type HarnessAdapter,
} from "../contract.ts";
import { TmuxRunner } from "../tmux-runner.ts";
import { liveProcess, type AgyTmuxDescriptor } from "./identity.ts";
import { idle, pasted } from "./pane.ts";
import {
  findReceipt,
  finishEvents,
  inputEvent,
  waitForCheckpoint,
  type Receipt,
  type Submission,
} from "./submission.ts";
import {
  launchPane,
  ownedRunner,
  hasWritableClient,
  replacePane,
} from "./native.ts";
import { point, TranscriptDivergedError } from "./transcript.ts";

export interface AgyTmuxOptions {
  cwd: string;
  executable: string;
  root: string;
  env: NodeJS.ProcessEnv;
  ackMs: number;
  pollMs?: number;
  saveDescriptor: (descriptor: AgyTmuxDescriptor) => void;
  saveSubmission: (submission: Submission) => void;
  isPending?: (correlationId: string) => boolean;
}

export class AgyTmuxAdapter implements HarnessAdapter {
  readonly capabilities: ReadonlySet<AdapterCapability> = new Set([
    "submit",
    "observe",
    "reconcile",
    "newSession",
    "attach",
  ]);
  private descriptor?: AgyTmuxDescriptor;
  private current: Submission | undefined;
  private closed = false;
  private sending = false;
  private emittedInput = false;
  private candidate: string | undefined;
  private readonly options: AgyTmuxOptions;
  constructor(
    options: AgyTmuxOptions,
    saved?: AgyTmuxDescriptor,
    submission?: Submission,
  ) {
    this.options = options;
    if (saved) this.descriptor = saved;
    this.current = submission;
  }

  snapshot(): AgyTmuxDescriptor {
    if (!this.descriptor)
      throw new Error("Antigravity tmux pane is not initialized");
    return this.descriptor;
  }
  private runner() {
    return new TmuxRunner(this.snapshot().server, this.options.env);
  }
  private get pollMs() {
    return this.options.pollMs ?? 500;
  }

  private save(next: AgyTmuxDescriptor): void {
    this.options.saveDescriptor(next);
    this.descriptor = next;
  }

  async newSession() {
    if (this.descriptor)
      throw new Error("Antigravity pane is already initialized");
    const id = randomUUID();
    this.descriptor = await launchPane(this.options, id);
    return { id };
  }

  private async guardedScreen(): Promise<string> {
    const saved = this.snapshot();
    const runner = this.runner();
    await runner.guardWorkspace(saved.pane, this.options.cwd);
    return (await hasWritableClient(runner)) ? "" : runner.capture(saved.pane);
  }
  private async waitScreen(
    predicate: (screen: string) => boolean,
  ): Promise<void> {
    const deadline = performance.now() + this.options.ackMs;
    do {
      if (!this.closed && predicate(await this.guardedScreen())) return;
      await sleep(this.pollMs);
    } while (!this.closed && performance.now() < deadline);
    throw new Error("Antigravity composer did not reach the expected state");
  }

  private async makeSubmission(input: AdapterInput): Promise<Submission> {
    const saved = this.snapshot();
    const envelope = `[THC message ${randomUUID()}]\n\n${input.text.replace(/\r\n/gu, "\n").trimEnd()}`;
    // Reject terminal control characters rather than letting the renderer hide them.
    if (
      Array.from(envelope).some(
        (char) =>
          (char.charCodeAt(0) < 32 && char !== "\n") ||
          char.charCodeAt(0) === 127,
      )
    )
      throw new Error(
        "Antigravity tmux input contains terminal control characters",
      );
    const common = {
      sessionId: saved.sessionId,
      correlationId: input.correlationId,
      envelope,
    };
    if (!saved.conversation)
      return { ...common, existing: saved.existing ?? [] };
    const before = await waitForCheckpoint(
      this.options.root,
      saved.conversation,
      saved.checkpoint,
      {
        timeoutMs: this.options.ackMs,
        pollMs: this.pollMs,
        closed: () => this.closed,
      },
    );
    return { ...common, before };
  }
  private async prepareSubmission(input: AdapterInput): Promise<Submission> {
    try {
      return await this.makeSubmission(input);
    } catch (error) {
      if (!(error instanceof TranscriptDivergedError)) throw error;
    }
    // The current request has not been pasted. Keep it in this submission
    // while retiring the old history, rather than making it uncertain.
    this.requireOpen();
    this.markReplacement("fresh");
    await this.recoverPane(await liveProcess(this.snapshot().pane));
    await this.waitScreen(idle);
    return this.makeSubmission(input);
  }
  async submit(input: AdapterInput): Promise<{ turnId?: string }> {
    if (
      this.current &&
      this.options.isPending?.(this.current.correlationId) === false
    )
      this.current = undefined;
    if (this.current || this.sending || this.closed)
      throw new Error("Antigravity tmux input is already in flight");
    this.sending = true;
    try {
      await this.waitScreen(idle);
      this.requireAvailablePane();
      const sent = await this.prepareSubmission(input);
      const runner = this.runner();
      const { pane } = this.snapshot();
      this.options.saveSubmission(sent);
      this.current = sent;
      this.candidate = undefined;
      this.emittedInput = false;
      if (!idle(await this.guardedScreen()))
        throw new Error("Antigravity composer changed before paste");
      this.requireOpen();
      this.save({
        ...this.snapshot(),
        draft: { envelope: sent.envelope, phase: "paste" },
      });
      await runner.paste(pane, sent.envelope, () => {
        this.requireOpen();
      });
      await this.waitScreen((screen) => pasted(screen, sent.envelope));
      this.requireOpen();
      this.save({
        ...this.snapshot(),
        draft: { envelope: sent.envelope, phase: "enter" },
      });
      await runner.key(pane, "Enter", () => {
        this.requireOpen();
      });
      await this.waitReceipt(sent);
      return { turnId: sent.correlationId };
    } catch (error) {
      if (error instanceof TranscriptDivergedError)
        this.markReplacement("fresh");
      throw error;
    } finally {
      this.sending = false;
    }
  }

  private async waitReceipt(sent: Submission): Promise<void> {
    const deadline = performance.now() + this.options.ackMs;
    do {
      if (await this.receipt(sent)) return;
      await sleep(this.pollMs);
    } while (!this.closed && performance.now() < deadline);
    throw new Error(
      "Antigravity did not confirm the input; it will not be replayed",
    );
  }

  private async receipt(sent: Submission): Promise<Receipt | undefined> {
    const saved = this.snapshot();
    const seen = await findReceipt(
      this.options.root,
      sent,
      saved.conversation,
      saved.checkpoint,
    );
    if (seen && (!saved.conversation || saved.draft)) {
      this.save({
        ...saved,
        draft: undefined,
        conversation: seen.id,
        checkpoint: saved.checkpoint ?? point(seen.input),
      });
    }
    return seen;
  }
  private confirmedEvents(
    sent: Submission,
    seen: Receipt | undefined,
  ): AdapterEvent[] {
    if (!seen) return [];
    const tail = seen.tail.at(-1);
    if (
      tail?.digest !== sent.confirmed?.digest ||
      tail?.step_index !== sent.confirmed?.index ||
      !tail
    )
      return [];
    return finishEvents(sent, { ...seen, nextInput: false }, true, false);
  }
  private async completion(
    sent: Submission,
    seen: Receipt | undefined,
    dead: boolean,
  ): Promise<AdapterEvent[]> {
    const confirmed = this.confirmedEvents(sent, seen);
    if (confirmed.length) return confirmed;
    if (dead) return this.interruption(sent);
    const ready = idle(await this.guardedScreen());
    const result = finishEvents(sent, seen, ready, false);
    const tail = seen?.tail.at(-1);
    const previous = this.candidate;
    this.candidate = result.length ? tail?.digest : undefined;
    if (!tail || !result.length || previous !== tail.digest) return [];
    // A crash after this checkpoint can replay the result even with no pane.
    this.options.saveSubmission({ ...sent, confirmed: point(tail) });
    this.save({ ...this.snapshot(), checkpoint: point(tail) });
    return result;
  }
  private async scan(dead: boolean): Promise<AdapterEvent[]> {
    const sent = this.current;
    if (!sent) return [];
    if (sent.interrupted) {
      this.current = undefined;
      return this.interruption(sent);
    }
    let seen: Receipt | undefined;
    try {
      seen = await this.receipt(sent);
    } catch (error) {
      if (!dead) throw error;
      if (error instanceof TranscriptDivergedError)
        this.markReplacement("fresh");
    }
    const events = seen && !this.emittedInput ? [inputEvent(sent, seen)] : [];
    if (seen) this.emittedInput = true;
    const completed = await this.completion(sent, seen, dead);
    if (completed.length) this.current = undefined;
    return [...events, ...completed];
  }
  private interruption(sent: Submission): AdapterEvent[] {
    if (!sent.interrupted)
      this.options.saveSubmission({ ...sent, interrupted: true });
    return finishEvents(sent, undefined, false, true);
  }
  private markReplacement(kind: "resume" | "fresh"): void {
    this.save({ ...this.snapshot(), replacement: kind });
  }
  private requireOpen(): void {
    if (this.closed) throw new Error("Antigravity tmux adapter closed");
  }
  private requireAvailablePane(): void {
    if (this.snapshot().replacement)
      throw new Error("Antigravity pane needs replacement");
  }
  private async detectReplacement(): Promise<void> {
    const draft = this.snapshot().draft;
    if (!draft) return;
    if (draft.phase === "paste" || (await this.hasStuckDraft(draft.envelope)))
      this.markReplacement("resume");
  }
  private async hasStuckDraft(envelope: string): Promise<boolean> {
    if (!pasted(await this.guardedScreen(), envelope)) return false;
    // An Enter on the old bridge may still be reaching the pane.
    await sleep(this.pollMs);
    const screen = await this.guardedScreen();
    return (
      !this.sending &&
      this.snapshot().draft?.envelope === envelope &&
      pasted(screen, envelope)
    );
  }
  private async inspectLive(): Promise<AdapterEvent[]> {
    await this.detectReplacement();
    if (this.sending) return [];
    this.requireAvailablePane();
    try {
      return await this.scan(false);
    } catch (error) {
      if (error instanceof TranscriptDivergedError)
        this.markReplacement("fresh");
      throw error;
    }
  }
  async reconcile(): Promise<AdapterEvent[]> {
    const saved = this.snapshot();
    const live = await liveProcess(saved.pane);
    if (live && !saved.replacement) {
      await ownedRunner(this.options, saved);
      try {
        return await this.inspectLive();
      } catch (error) {
        if (!this.snapshot().replacement) throw error;
      }
    }
    return this.recoverPane(live);
  }
  private async recoverPane(live: boolean): Promise<AdapterEvent[]> {
    const { replacement } = this.snapshot();
    const sent = this.current;
    const events = replacement
      ? sent
        ? this.interruption(sent)
        : []
      : await this.scan(true);
    this.save(await replacePane(this.options, this.snapshot(), live));
    this.current = undefined;
    return events;
  }
  private async observePane(): Promise<AdapterEvent[]> {
    const live = await liveProcess(this.snapshot().pane);
    // Submission may have started while the process probe was in flight.
    if (this.sending || this.closed) return [];
    if (!live) throw new Error("Antigravity pane exited");
    return this.inspectLive();
  }
  async *observe(): AsyncIterable<AdapterEvent> {
    while (!this.closed) {
      if (!this.sending) yield* await this.observePane();
      await sleep(this.pollMs);
    }
  }
  async pendingState(): Promise<"none" | "some" | "unknown"> {
    if (this.current || this.sending) return "some";
    return idle(await this.guardedScreen()) ? "none" : "unknown";
  }
  async attach() {
    const saved = this.snapshot();
    await ownedRunner(this.options, saved);
    // A writable client could switch conversations behind the bridge.
    return {
      command: "tmux",
      args: ["-L", saved.server, "attach-session", "-r", "-t", "agy"],
    };
  }
  async terminate(): Promise<void> {
    const saved = this.descriptor;
    if (!saved || !(await liveProcess(saved.pane))) return;
    const runner = await ownedRunner(this.options, saved);
    await runner.run("kill-server");
  }
  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
  interrupt(): Promise<void> {
    return Promise.reject(new UnsupportedCapabilityError("interrupt"));
  }
  approve(): Promise<void> {
    return Promise.reject(new UnsupportedCapabilityError("approve"));
  }
}
