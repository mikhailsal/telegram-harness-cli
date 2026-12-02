import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  AcpRpcError,
  AcpTransport,
} from "../../../src/adapters/agy-acp/transport.ts";

const childProgram = String.raw`
let input = "";
const frame = (value) => JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  for (;;) {
    const end = input.indexOf("\n");
    if (end < 0) return;
    const message = JSON.parse(input.slice(0, end)); input = input.slice(end + 1);
    if (message.method === "version") process.stdout.write(frame({ id: message.id, result: message.jsonrpc ?? null }));
    if (message.method === "echo") process.stdout.write(frame({ id: message.id, result: message.params }));
    if (message.method === "error") process.stdout.write(frame({ id: message.id, error: { code: 7, message: "nope" } }));
    if (message.method === "wrong-id") process.stdout.write(frame({ id: String(message.id), result: "wrong type" }));
    if (message.method === "request") process.stdout.write('not json\n{"method":"not-rpc"}\n' + frame({ id: "server", method: "ask", params: { ok: true } }));
    if (message.method === "oversized") process.stdout.write("x".repeat(1_048_577) + "\n" + frame({ method: "after-oversized" }));
    if (message.method === "die") process.exit(3);
    if (message.method === "stderr") process.stderr.write("diagnostic\\n");
    if (message.id === "server" && "result" in message) process.stdout.write(frame({ method: "response-received", params: message }));
    if (message.id === "server" && "error" in message) process.stdout.write(frame({ method: "error-received", params: message }));
  }
});`;

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function transport(onMessage = vi.fn(), onDisconnect = vi.fn()) {
  const directory = await mkdtemp(join(tmpdir(), "thc-acp-"));
  directories.push(directory);
  const stderrPath = join(directory, "stderr.log");
  const instance = new AcpTransport(
    {
      executable: process.execPath,
      args: ["-e", childProgram],
      cwd: directory,
      env: process.env,
      stderrPath,
    },
    onMessage,
    onDisconnect,
  );
  await instance.start();
  return { directory, instance, onMessage, onDisconnect };
}

it("frames calls, notifications, and typed RPC results", async () => {
  const { instance } = await transport();
  try {
    await expect(instance.call("version", {})).resolves.toBe("2.0");
    await expect(instance.call("echo", { value: 1 })).resolves.toEqual({
      value: 1,
    });
    const rpcFailure = instance.call("error", {});
    await expect(rpcFailure).rejects.toBeInstanceOf(AcpRpcError);
    await expect(rpcFailure).rejects.toEqual(
      expect.objectContaining({
        name: "AcpRpcError",
        code: 7,
        message: "nope",
      }),
    );
    await expect(instance.call("wrong-id", {}, 20)).rejects.toThrow(
      "timed out",
    );
    await instance.notify("stderr", {});
  } finally {
    await instance.close();
  }
});

it("awaits the spawn hook before exposing the subprocess", async () => {
  const directory = await mkdtemp(join(tmpdir(), "thc-acp-"));
  directories.push(directory);
  const onSpawn = vi.fn((pid: number) => {
    expect(pid).toBeGreaterThan(0);
    return Promise.resolve();
  });
  const instance = new AcpTransport(
    {
      executable: process.execPath,
      args: ["-e", childProgram],
      cwd: directory,
      env: process.env,
      stderrPath: join(directory, "stderr.log"),
      onSpawn,
    },
    () => undefined,
    () => undefined,
  );
  try {
    await instance.start();
    expect(onSpawn).toHaveBeenCalledTimes(1);
  } finally {
    await instance.close();
  }
});

it("terminates the child when its spawn hook rejects", async () => {
  const directory = await mkdtemp(join(tmpdir(), "thc-acp-"));
  directories.push(directory);
  const instance = new AcpTransport(
    {
      executable: process.execPath,
      args: ["-e", childProgram],
      cwd: directory,
      env: process.env,
      stderrPath: join(directory, "stderr.log"),
      onSpawn: () => Promise.reject(new Error("recording failed")),
    },
    () => undefined,
    () => undefined,
  );
  await expect(instance.start()).rejects.toThrow("recording failed");
  await expect(instance.close()).resolves.toBeUndefined();
});

it("delivers server requests but ignores malformed output", async () => {
  const { instance, onMessage } = await transport();
  try {
    await instance.notify("request", {});
    await vi.waitFor(() => {
      expect(onMessage).toHaveBeenCalledWith({
        id: "server",
        method: "ask",
        params: { ok: true },
      });
    });
    expect(onMessage).toHaveBeenCalledTimes(1);
    await instance.respond("server", { answer: true });
    await vi.waitFor(() => {
      expect(onMessage).toHaveBeenCalledWith({
        method: "response-received",
        params: { jsonrpc: "2.0", id: "server", result: { answer: true } },
      });
    });
    await instance.reject("server", -32602, "Unsupported ACP request");
    await vi.waitFor(() => {
      expect(onMessage).toHaveBeenCalledWith({
        method: "error-received",
        params: {
          jsonrpc: "2.0",
          id: "server",
          error: { code: -32602, message: "Unsupported ACP request" },
        },
      });
    });
  } finally {
    await instance.close();
  }
});

it("rejects pending calls and reports an unexpected child death", async () => {
  const { instance, onDisconnect } = await transport();
  await expect(instance.call("die", {}, null)).rejects.toThrow("disconnected");
  await vi.waitFor(() => {
    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });
  await expect(instance.call("echo", {})).rejects.toThrow("disconnected");
  await instance.close();
});

it("appends child stderr to its private log", async () => {
  const { directory, instance } = await transport();
  try {
    await instance.notify("stderr", {});
    await vi.waitFor(async () => {
      expect(await readFile(join(directory, "stderr.log"), "utf8")).toContain(
        "diagnostic",
      );
    });
  } finally {
    await instance.close();
  }
});

it("refuses an insecure stderr log before spawning", async () => {
  const directory = await mkdtemp(join(tmpdir(), "thc-acp-"));
  directories.push(directory);
  const stderrPath = join(directory, "stderr.log");
  await writeFile(stderrPath, "", { mode: 0o600 });
  await chmod(stderrPath, 0o644);
  const instance = new AcpTransport(
    {
      executable: process.execPath,
      args: ["-e", childProgram],
      cwd: directory,
      env: process.env,
      stderrPath,
    },
    () => undefined,
    () => undefined,
  );
  await expect(instance.start()).rejects.toThrow("private regular file");
});

it("closes the stderr descriptor when spawning fails", async () => {
  const directory = await mkdtemp(join(tmpdir(), "thc-acp-"));
  directories.push(directory);
  const instance = new AcpTransport(
    {
      executable: join(directory, "missing-command"),
      args: [],
      cwd: directory,
      env: process.env,
      stderrPath: join(directory, "stderr.log"),
    },
    () => undefined,
    () => undefined,
  );
  await expect(instance.start()).rejects.toThrow();
});

it("drops one oversized output frame and continues at the next frame", async () => {
  const { instance, onMessage } = await transport();
  try {
    await instance.notify("oversized", {});
    await vi.waitFor(() => {
      expect(onMessage).toHaveBeenCalledWith({ method: "after-oversized" });
    });
  } finally {
    await instance.close();
  }
});
