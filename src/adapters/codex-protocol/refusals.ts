import type { AdapterEvent } from "../contract.ts";
import { refusal } from "./requests.ts";

interface Refused {
  sessionId: string;
  method: string;
  id: string | number;
}

/**
 * Refuses the requests the bridge cannot show. Codex sends a request to every
 * client of the thread and takes the first answer. `thc attach` and `thc
 * doctor` are such clients too, but they never read events. They must leave the
 * request to the terminal or the bridge, so refusals wait for `start`.
 */
export class Refusals {
  private readonly send: (message: Record<string, unknown>) => void;
  private readonly report: (event: AdapterEvent) => void;
  private readonly waiting = new Map<string | number, Refused>();
  private started = false;
  constructor(
    send: (message: Record<string, unknown>) => void,
    report: (event: AdapterEvent) => void,
  ) {
    this.send = send;
    this.report = report;
  }
  start(): void {
    this.started = true;
    const waiting = [...this.waiting.values()];
    this.waiting.clear();
    for (const request of waiting) this.refuse(request);
  }
  add(request: Refused): void {
    if (this.started) this.refuse(request);
    else this.waiting.set(request.id, request);
  }
  /** Another client answered the request. */
  drop(id: string | number): void {
    this.waiting.delete(id);
  }
  clear(): void {
    this.waiting.clear();
  }
  private refuse({ sessionId, method, id }: Refused): void {
    try {
      this.send(refusal(method, id));
    } catch {
      return; // The connection is closing; Codex repeats the request.
    }
    this.report({
      kind: "request-refused",
      sessionId,
      cursor: `request/${String(id)}/refused`,
      text: method,
    });
  }
}
