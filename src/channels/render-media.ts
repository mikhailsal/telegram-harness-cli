import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_FILE = 20 * 1024 * 1024;
const MAX_PHOTO = 10_000_000;
export interface LocalMedia {
  kind: "photo" | "document";
  filePath: string;
  fileName: string;
  digest: string;
}
interface FileIdentity {
  dev: bigint;
  ino: bigint;
}
export interface ProtectedFile {
  path: string;
  original: FileIdentity | undefined;
}
export interface MediaNode {
  type: string;
  url?: string | undefined;
  alt?: string | null | undefined;
  value?: string | undefined;
  children?: unknown[] | undefined;
  position?:
    | {
        start: { offset?: number | undefined };
        end: { offset?: number | undefined };
      }
    | undefined;
}
export interface MediaEdit {
  start: number;
  end: number;
  replacement: string;
  media: LocalMedia;
}
export class LocalMediaError extends Error {}
function permitted(root: string, path: string): boolean {
  const inside = relative(root, path);
  if (
    !inside ||
    inside === ".." ||
    inside.startsWith(`../`) ||
    isAbsolute(inside)
  )
    return false;
  const parts = inside.split("/");
  return parts[0] !== ".thc" || parts[1] === "files";
}
function localPath(url: string, root: string): string | undefined {
  if (url.startsWith("file:")) {
    try {
      return fileURLToPath(url);
    } catch {
      return;
    }
  }
  if (!url || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/iu.test(url)) return;
  try {
    return resolve(root, decodeURIComponent(url));
  } catch {
    return;
  }
}
function fileIdentity(path: string): FileIdentity | undefined {
  const file = statSync(path, { bigint: true, throwIfNoEntry: false });
  return file?.isFile() ? { dev: file.dev, ino: file.ino } : undefined;
}
export function protectLocalFile(root: string, file: string): ProtectedFile {
  const path = resolve(root, file);
  try {
    return { path, original: fileIdentity(path) };
  } catch {
    return { path, original: undefined };
  }
}
function sameFile(first: FileIdentity, second: FileIdentity): boolean {
  return first.dev === second.dev && first.ino === second.ino;
}
function isProtected(
  protectedFile: ProtectedFile | undefined,
  actual: string,
  info: FileIdentity,
): boolean {
  if (!protectedFile) return false;
  const { path, original } = protectedFile;
  if (!original || path === actual || sameFile(original, info)) return true;
  // The running bridge keeps its original token, even if the path is replaced.
  const current = fileIdentity(path);
  return !current || sameFile(current, info);
}
function readChecked(
  root: string,
  path: string,
  protectedFile?: ProtectedFile,
): { path: string; bytes: Buffer } {
  const base = realpathSync(root);
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const actual = realpathSync(`/proc/self/fd/${String(fd)}`);
    const info = fstatSync(fd, { bigint: true });
    if (
      !permitted(base, actual) ||
      !info.isFile() ||
      info.size > BigInt(MAX_FILE) ||
      isProtected(protectedFile, actual, info)
    )
      throw new LocalMediaError("local-file-unavailable");
    const bytes = Buffer.alloc(Number(info.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new LocalMediaError("local-file-changed");
      offset += count;
    }
    const final = fstatSync(fd, { bigint: true });
    if (
      final.size !== info.size ||
      final.mtimeNs !== info.mtimeNs ||
      final.ctimeNs !== info.ctimeNs
    )
      throw new LocalMediaError("local-file-changed");
    return { path: actual, bytes };
  } finally {
    closeSync(fd);
  }
}
function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
export function mediaBytes(
  root: string,
  item: LocalMedia,
  protectedFile?: ProtectedFile,
): Buffer {
  try {
    const result = readChecked(root, item.filePath, protectedFile);
    if (result.path !== item.filePath || digest(result.bytes) !== item.digest)
      throw new LocalMediaError("local-file-changed");
    return result.bytes;
  } catch (error) {
    if (error instanceof LocalMediaError) throw error;
    throw new LocalMediaError("local-file-unavailable");
  }
}
function nodeText(node: MediaNode): string {
  if (node.type === "image") return node.alt ?? "";
  if (node.value !== undefined) return node.value;
  return (node.children ?? [])
    .map((child) => nodeText(child as MediaNode))
    .join("");
}
export function mediaEdit(
  node: MediaNode,
  root: string,
  protectedFile?: ProtectedFile,
): MediaEdit | undefined {
  const start = node.position?.start.offset,
    end = node.position?.end.offset;
  if (
    (node.type !== "link" && node.type !== "image") ||
    !node.url ||
    start === undefined ||
    end === undefined
  )
    return;
  const path = localPath(node.url, root);
  if (!path) return;
  try {
    const file = readChecked(root, path, protectedFile);
    const fileName = Array.from(basename(file.path), (char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 32 || code === 127 ? "_" : char;
    }).join("");
    const photo = isPhoto(fileName, file.bytes.length);
    return {
      start,
      end,
      replacement: nodeText(node) || fileName,
      media: {
        kind: photo ? "photo" : "document",
        filePath: file.path,
        fileName,
        digest: digest(file.bytes),
      },
    };
  } catch {
    return;
  }
}
function isPhoto(fileName: string, size: number): boolean {
  return (
    [".png", ".jpg", ".jpeg"].includes(extname(fileName).toLowerCase()) &&
    size <= MAX_PHOTO
  );
}
