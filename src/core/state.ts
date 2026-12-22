import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { ZodError, type ZodType } from "zod";

export function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function atomicJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(value));
      // Without this, a power loss can leave the renamed file with stale data.
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch((error: unknown) => {
      if (!isMissing(error)) throw error;
    });
  }
}

export async function readJson<T>(
  path: string,
  schema: ZodType<T>,
  fallback: T,
): Promise<T> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return schema.parse(value);
  } catch (error) {
    if (isMissing(error)) return fallback;
    throw error;
  }
}

function isInvalid(error: unknown): boolean {
  return error instanceof SyntaxError || error instanceof ZodError;
}

/** Holds state the bridge can lose: an unreadable value counts as missing. */
export class StateFile<T> {
  private readonly path: string;
  private readonly schema: ZodType<T>;
  private readonly fallback: T;
  private queue: Promise<void> = Promise.resolve();
  constructor(path: string, schema: ZodType<T>, fallback: T) {
    this.path = path;
    this.schema = schema;
    this.fallback = fallback;
  }
  async read(): Promise<T> {
    await this.queue;
    return this.load();
  }
  private async load(): Promise<T> {
    try {
      return await readJson(this.path, this.schema, this.fallback);
    } catch (error) {
      if (isInvalid(error)) return this.fallback;
      throw error;
    }
  }
  /** Writes nothing when `mutate` returns the value it was given. */
  update(mutate: (current: T) => T): Promise<T> {
    const operation = this.queue.then(async () => {
      const current = await this.load();
      const changed = mutate(current);
      if (changed === current) return current;
      const next = this.schema.parse(changed);
      await atomicJson(this.path, next);
      return next;
    });
    this.queue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }
}
