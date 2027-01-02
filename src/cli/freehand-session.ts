import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { isMissingFile, readObject } from "../adapters/freehand/files.js";
import type { FreehandSession } from "../adapters/freehand/index.js";
import { CliError } from "./errors.js";

const configSchema = z.object({ workdir: z.string().min(1) });
const list = "Run freehand sessions in this folder to list its conversations";

function refused(what: string, fix = list): CliError {
  return new CliError("E_USAGE", what, fix, 2);
}

/** Freehand accepts the start of an ID too, when it means one conversation. */
async function matchingId(root: string, requested: string): Promise<string> {
  const entries = await readdir(root, { withFileTypes: true }).catch(
    (error: unknown) => {
      if (isMissingFile(error)) return [];
      throw error;
    },
  );
  const [id, ...others] = entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(requested))
    .map((entry) => entry.name);
  if (id === undefined)
    throw refused(`Freehand has no conversation ${requested}`);
  if (others.length)
    throw refused(
      `${String(others.length + 1)} Freehand conversations start with ${requested}`,
      "Give the whole ID",
    );
  return id;
}

async function workingFolder(path: string, id: string): Promise<string> {
  try {
    const config = await readObject(join(path, "config.json"));
    return configSchema.parse(config).workdir;
  } catch {
    throw refused(`The settings of conversation ${id} cannot be read`);
  }
}

async function sameFolder(one: string, other: string): Promise<boolean> {
  const [first, second] = await Promise.all(
    [one, other].map((path) => realpath(path).catch(() => undefined)),
  );
  return first !== undefined && first === second;
}

/** Freehand holds this lock while a task runs, not while a terminal is open. */
async function runsNow(path: string): Promise<boolean> {
  const lock = await stat(join(path, ".state", "session.lock")).catch(
    (error: unknown) => {
      if (isMissingFile(error)) return undefined;
      throw error;
    },
  );
  if (!lock) return false;
  const held = new RegExp(`FLOCK .*:${String(lock.ino)} 0 EOF$`, "mu");
  return held.test(await readFile("/proc/locks", "utf8"));
}

/** A conversation of this folder that no Freehand process is working on. */
export async function findFreehandSession(
  home: string,
  directory: string,
  requested: string,
): Promise<FreehandSession> {
  const root = join(home, "sessions");
  const id = await matchingId(root, requested);
  const path = join(root, id);
  const folder = await workingFolder(path, id);
  if (!(await sameFolder(folder, directory)))
    throw refused(`Conversation ${id} works in another folder: ${folder}`);
  if (await runsNow(path))
    throw refused(
      `A task is running in conversation ${id}`,
      "Wait until it ends and rerun thc resume",
    );
  return { id, path };
}
