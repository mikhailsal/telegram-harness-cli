import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";

export type AcpRequestId = string | number;

export interface AcpIncoming {
  id?: AcpRequestId;
  method: string;
  params?: unknown;
}

export class AcpRpcError extends Error {
  readonly code: number;

  constructor(message: string, code: number) {
    super(message);
    this.name = "AcpRpcError";
    this.code = code;
  }
}

export interface AcpProcessOptions {
  executable: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stderrPath: string;
  /**
   * Lets the harness record a newly launched child before any ACP request can
   * create or resume a session.  It is deliberately process-only: the
   * transport knows nothing about persistence.
   */
  onSpawn?: (pid: number) => Promise<void>;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

export interface AcpCall {
  /** Resolves once the JSON-RPC frame was accepted by the child stdin. */
  readonly written: Promise<void>;
  /** Resolves or rejects when the ACP server eventually answers the request. */
  readonly result: Promise<unknown>;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const CLOSE_GRACE_MS = 1_000;
const MAX_LINE_BUFFER = 1_048_576;

/** A newline-delimited JSON-RPC transport for ACP subprocesses. */
export class AcpTransport {
  private child: ChildProcess | undefined;
  private stderrHandle: Awaited<ReturnType<typeof open>> | undefined;
  private readonly pending = new Map<AcpRequestId, Pending>();
  private sequence = 0;
  private buffer = "";
  private discardingLine = false;
  private starting: Promise<void> | undefined;
  private started = false;
  private closing = false;
  private disconnected = false;
  private readonly options: AcpProcessOptions;
  private readonly onMessage: (message: AcpIncoming) => void;
  private readonly onDisconnect: () => void;

  constructor(
    options: AcpProcessOptions,
    onMessage: (message: AcpIncoming) => void,
    onDisconnect: () => void,
  ) {
    this.options = options;
    this.onMessage = onMessage;
    this.onDisconnect = onDisconnect;
  }

  start(): Promise<void> {
    if (this.closing)
      return Promise.reject(new Error("ACP transport is closed"));
    if (this.starting)
      return Promise.reject(new Error("ACP transport already started"));
    return (this.starting = this.spawnChild());
  }

  private async spawnChild(): Promise<void> {
    this.stderrHandle = await openStderr(this.options.stderrPath);
    if (this.closing) {
      await this.closeStderr();
      throw new Error("ACP transport closed during startup");
    }

    let child: ChildProcess;
    try {
      child = spawn(this.options.executable, [...this.options.args], {
        cwd: this.options.cwd,
        env: this.options.env,
        stdio: ["pipe", "pipe", this.stderrHandle.fd],
      });
    } catch (error) {
      await this.closeStderr();
      throw error;
    }
    this.child = child;
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      this.receive(chunk);
    });
    child.stdout?.on("error", () => {
      this.terminate(child);
    });
    child.stdin?.on("error", () => {
      this.terminate(child);
    });
    child.once("close", () => {
      this.finish(child);
    });

    await this.awaitSpawn(child);
  }

  private async awaitSpawn(child: ChildProcess): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => {
        this.started = true;
        resolve();
      });
      child.once("error", (error) => {
        this.finish(child);
        reject(error);
      });
    }).catch(async (error: unknown) => {
      await this.closeStderr();
      throw error;
    });
    if (this.options.onSpawn) {
      try {
        if (child.pid === undefined)
          throw new Error("ACP child did not provide a process ID");
        await this.options.onSpawn(child.pid);
      } catch (error) {
        await this.abortStartup(child);
        throw error;
      }
    }
  }

  private async abortStartup(child: ChildProcess): Promise<void> {
    this.closing = true;
    const closed = new Promise<void>((resolve) => child.once("close", resolve));
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await Promise.race([
        closed,
        new Promise<void>((resolve) => setTimeout(resolve, CLOSE_GRACE_MS)),
      ]);
      child.kill("SIGKILL");
      await closed;
    }
    await this.closeStderr();
  }

  async call(
    method: string,
    params: unknown,
    timeoutMs: number | null = DEFAULT_TIMEOUT_MS,
  ): Promise<unknown> {
    return this.dispatch(method, params, timeoutMs).result;
  }

  /**
   * Starts a request without waiting for its terminal ACP response.  ACP
   * prompt calls deliberately use this: a response is the end of a turn, not
   * an acknowledgement that a steer has been accepted.
   */
  dispatch(
    method: string,
    params: unknown,
    timeoutMs: number | null = DEFAULT_TIMEOUT_MS,
  ): AcpCall {
    const id = ++this.sequence;
    const result = new Promise<unknown>((resolve, reject) => {
      const pending: Pending = { resolve, reject };
      if (timeoutMs !== null) {
        pending.timer = setTimeout(() => {
          if (this.pending.delete(id))
            reject(new Error("ACP request timed out; outcome may be unknown"));
        }, timeoutMs);
      }
      this.pending.set(id, pending);
    });
    // The promise gets returned to the caller, but this handler also prevents
    // an unobserved rejection when only `written` is awaited first.
    void result.catch(() => undefined);
    const written = this.send({ id, method, params });
    void written.catch((error: unknown) => {
      this.settle(
        id,
        undefined,
        error instanceof Error ? error : new Error(String(error)),
      );
    });
    return { written, result };
  }

  notify(method: string, params: unknown): Promise<void> {
    return this.send({ method, params });
  }

  respond(id: AcpRequestId, result: unknown): Promise<void> {
    return this.send({ id, result });
  }

  reject(id: AcpRequestId, code: number, message: string): Promise<void> {
    return this.send({ id, error: { code, message } });
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.starting?.catch(() => undefined);
    const child = this.child;
    if (!child || this.disconnected) {
      await this.closeStderr();
      return;
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await Promise.race([
        new Promise<void>((resolve) => child.once("close", resolve)),
        new Promise<void>((resolve) => setTimeout(resolve, CLOSE_GRACE_MS)),
      ]);
      if (this.child === child) child.kill("SIGKILL");
    }
    await new Promise<void>((resolve) => {
      if (this.disconnected) resolve();
      else child.once("close", resolve);
    });
    await this.closeStderr();
  }

  private send(value: Record<string, unknown>): Promise<void> {
    const child = this.child;
    if (
      this.closing ||
      !this.started ||
      this.disconnected ||
      !child?.stdin?.writable
    )
      return Promise.reject(new Error("ACP transport is disconnected"));
    let frame: string;
    try {
      frame = `${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`;
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
    const stdin = child.stdin;
    return new Promise((resolve, reject) => {
      stdin.write(frame, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      if (this.discardingLine) this.discardingLine = false;
      else if (line.length <= MAX_LINE_BUFFER) this.receiveLine(line);
    }
    if (this.buffer.length > MAX_LINE_BUFFER) {
      this.buffer = "";
      this.discardingLine = true;
    }
  }

  private receiveLine(line: string): void {
    const value = parseFrame(line);
    if (!value) return;
    const id = value.id;
    if (isId(id) && typeof value.method !== "string") {
      this.receiveResponse(id, value);
      return;
    }
    if (typeof value.method !== "string" || (id !== undefined && !isId(id)))
      return;
    const message: AcpIncoming = { method: value.method };
    if (id !== undefined) message.id = id;
    if ("params" in value) message.params = value.params;
    this.onMessage(message);
  }

  private receiveResponse(
    id: AcpRequestId,
    value: Record<string, unknown>,
  ): void {
    const error = value.error;
    if (
      isRecord(error) &&
      typeof error.code === "number" &&
      typeof error.message === "string"
    )
      this.settle(id, undefined, new AcpRpcError(error.message, error.code));
    else if ("result" in value) this.settle(id, value.result);
  }

  private settle(id: AcpRequestId, result?: unknown, error?: Error): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    if (error) pending.reject(error);
    else pending.resolve(result);
  }

  private finish(child: ChildProcess): void {
    if (this.child !== child || this.disconnected) return;
    this.disconnected = true;
    this.child = undefined;
    for (const [id] of this.pending)
      this.settle(
        id,
        undefined,
        new Error("ACP transport disconnected; outcome may be unknown"),
      );
    void this.closeStderr();
    if (this.started && !this.closing) this.onDisconnect();
  }

  private terminate(child: ChildProcess): void {
    if (this.child !== child || this.disconnected) return;
    if (child.exitCode === null && child.signalCode === null)
      void this.killAndWait(child);
  }

  private async killAndWait(child: ChildProcess): Promise<void> {
    const closed = new Promise<void>((resolve) => child.once("close", resolve));
    child.kill("SIGKILL");
    await closed;
  }

  private async closeStderr(): Promise<void> {
    const handle = this.stderrHandle;
    this.stderrHandle = undefined;
    if (handle) await handle.close().catch(() => undefined);
  }
}

function parseFrame(line: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(line) as unknown;
    if (isRecord(value) && value.jsonrpc === "2.0") return value;
  } catch {
    // Stdout can include non-protocol messages.
  }
}

async function openStderr(path: string) {
  const handle = await open(
    path,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_APPEND |
      constants.O_NONBLOCK |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const info = await handle.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.nlink !== 1)
      throw new Error("ACP stderr log must be a private regular file");
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is AcpRequestId {
  return typeof value === "string" || typeof value === "number";
}
