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
import {
  guardLaunch,
  liveProcess,
  type AgyTmuxDescriptor,
} from "./identity.ts";
import { idle, pasted } from "./pane.ts";
import {
  findReceipt,
  finishEvents,
  inputEvent,
  type Receipt,
  type Submission,
} from "./submission.ts";
import { checkPoint, conversations, point, transcript } from "./transcript.ts";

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

  private async launch(
    sessionId: string,
    conversation?: string,
  ): Promise<void> {
    const server = `thc-agy-${randomUUID()}` as const;
    const runner = new TmuxRunner(server, this.options.env);
    const { cwd, executable } = this.options;
    const existing = conversation
      ? undefined
      : await conversations(this.options.root);
    try {
      const pane = await runner.start({
        cwd,
        session: "agy",
        argv: [
          executable,
          "--mode",
          "auto",
          ...(conversation ? ["--conversation", conversation] : []),
        ],
        sessionEnv: { THC_AGY_TMUX_OWNER: server },
        ignoreUserConfig: true,
      });
      this.descriptor = {
        ...this.descriptor,
        kind: "agy-tmux",
        sessionId,
        server,
        cwd,
        pane,
        ...(conversation ? { conversation } : { existing }),
      };
    } catch (error) {
      // The socket name was generated here and has never been used before.
      await runner.run("kill-server").catch(() => undefined);
      throw error;
    }
  }
  async newSession() {
    if (this.descriptor)
      throw new Error("Antigravity pane is already initialized");
    const id = randomUUID();
    await this.launch(id);
    return { id };
  }

  private async guardedScreen(): Promise<string> {
    const saved = this.snapshot();
    const runner = this.runner();
    await runner.guardWorkspace(saved.pane, this.options.cwd);
    const clients = (
      await runner.run("list-clients", "-F", "#{client_flags}")
    ).trim();
    if (
      clients
        .split("\n")
        .some((flags) => flags && !flags.split(",").includes("read-only"))
    )
      return "";
    return runner.capture(saved.pane);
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
    const rows = await transcript(this.options.root, saved.conversation);
    const last = rows?.at(-1);
    if (!rows || !last)
      throw new Error("Bound Antigravity transcript is unavailable");
    checkPoint(rows, saved.checkpoint);
    return { ...common, before: point(last) };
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
      const sent = await this.makeSubmission(input);
      const runner = this.runner();
      const { pane } = this.snapshot();
      this.options.saveSubmission(sent);
      this.current = sent;
      this.candidate = undefined;
      this.emittedInput = false;
      if (!idle(await this.guardedScreen()))
        throw new Error("Antigravity composer changed before paste");
      await runner.paste(pane, sent.envelope);
      await this.waitScreen((screen) => pasted(screen, sent.envelope));
      await runner.key(pane, "Enter");
      await this.waitReceipt(sent);
      return { turnId: sent.correlationId };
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
    if (seen && !saved.conversation) {
      this.descriptor = {
        ...saved,
        conversation: seen.id,
        checkpoint: point(seen.input),
      };
      this.options.saveDescriptor(this.descriptor);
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
    if (dead) return finishEvents(sent, seen, false, true);
    const ready = idle(await this.guardedScreen());
    const result = finishEvents(sent, seen, ready, false);
    const tail = seen?.tail.at(-1);
    const previous = this.candidate;
    this.candidate = result.length ? tail?.digest : undefined;
    if (!tail || !result.length || previous !== tail.digest) return [];
    // A crash after this checkpoint can replay the result even with no pane.
    this.options.saveSubmission({ ...sent, confirmed: point(tail) });
    this.descriptor = { ...this.snapshot(), checkpoint: point(tail) };
    this.options.saveDescriptor(this.descriptor);
    return result;
  }
  private async scan(dead: boolean): Promise<AdapterEvent[]> {
    const sent = this.current;
    if (!sent) return [];
    let seen: Receipt | undefined;
    try {
      seen = await this.receipt(sent);
    } catch (error) {
      if (!dead) throw error;
    }
    const events = seen && !this.emittedInput ? [inputEvent(sent, seen)] : [];
    if (seen) this.emittedInput = true;
    const completed = await this.completion(sent, seen, dead);
    if (completed.length) this.current = undefined;
    return [...events, ...completed];
  }
  async reconcile(): Promise<AdapterEvent[]> {
    const saved = this.snapshot();
    if (await liveProcess(saved.pane)) {
      await guardLaunch(saved, this.options.executable);
      await this.runner().guardWorkspace(saved.pane, this.options.cwd);
      return this.scan(false);
    }
    const events = await this.scan(true);
    await this.launch(saved.sessionId, this.snapshot().conversation);
    this.options.saveDescriptor(this.snapshot());
    return events;
  }
  async *observe(): AsyncIterable<AdapterEvent> {
    while (!this.closed) {
      if (!(await liveProcess(this.snapshot().pane)))
        throw new Error("Antigravity pane exited");
      if (!this.sending) yield* await this.scan(false);
      await sleep(this.pollMs);
    }
  }
  async pendingState(): Promise<"none" | "some" | "unknown"> {
    if (this.current || this.sending) return "some";
    return idle(await this.guardedScreen()) ? "none" : "unknown";
  }
  async attach() {
    const saved = this.snapshot();
    await guardLaunch(saved, this.options.executable);
    await this.runner().guardWorkspace(saved.pane, this.options.cwd);
    // A writable client could switch conversations behind the bridge.
    return {
      command: "tmux",
      args: ["-L", saved.server, "attach-session", "-r", "-t", "agy"],
    };
  }
  async terminate(): Promise<void> {
    const saved = this.descriptor;
    if (!saved || !(await liveProcess(saved.pane))) return;
    await guardLaunch(saved, this.options.executable);
    await this.runner().guardWorkspace(saved.pane, this.options.cwd);
    await this.runner().run("kill-server");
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
