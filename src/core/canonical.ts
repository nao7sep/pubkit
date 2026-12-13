/**
 * Deterministic Canonical JSON serialization, safe JSON reading, and durable write-flush-rename helpers.
 * Preserves remote string bytes verbatim (no global NFC mutation on archived content).
 */

import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { PubKitError, fsError } from "./errors.ts";
import { sleep } from "./sleep.ts";

const WINDOWS_TRANSIENT_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const DEFAULT_WINDOWS_RENAME_DELAYS_MS = [25, 50, 100, 200] as const;

/**
 * Atomically renames `srcPath` onto `destPath`, retrying transient Windows NTFS lock errors
 * (`EPERM`/`EBUSY`/`EACCES`, e.g. from antivirus scanners or sync clients) a few times with
 * short backoff. Fails immediately on non-Windows platforms or non-transient errors.
 */
export async function renameWithRetry(
  srcPath: string,
  destPath: string,
  options?: {
    signal?: AbortSignal;
    platform?: NodeJS.Platform;
    renameFn?: typeof rename;
    delaysMs?: readonly number[];
  },
): Promise<void> {
  const platform = options?.platform ?? process.platform;
  const renameFn = options?.renameFn ?? rename;
  const delays = options?.delaysMs ?? DEFAULT_WINDOWS_RENAME_DELAYS_MS;

  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameFn(srcPath, destPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (platform !== "win32" || !code || !WINDOWS_TRANSIENT_RENAME_CODES.has(code) || attempt >= delays.length) {
        throw err;
      }
      await sleep(delays[attempt]!, options?.signal);
    }
  }
}

export function codePointCompare(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  const src = value as Record<string, unknown>;
  const sortedKeys = Object.keys(src).sort(codePointCompare);
  // Null-prototype object avoids silently swallowing a literal "__proto__" key.
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of sortedKeys) {
    const v = src[key];
    if (v === undefined) continue;
    out[key] = canonicalizeValue(v);
  }
  return out;
}

/**
 * Serializes any JSON-compatible value with recursively sorted keys,
 * 2-space indentation, LF line endings, and a trailing newline.
 */
export function canonicalJson(value: unknown): string {
  return `${JSON.stringify(canonicalizeValue(value), null, 2)}\n`;
}

/**
 * Resolves an existing symlink target so atomic rename updates the target file instead of
 * replacing the symlink itself; returns the original path if the file does not exist yet.
 */
export async function resolveSymlinkTarget(filePath: string): Promise<string> {
  try {
    return await realpath(filePath);
  } catch {
    return filePath;
  }
}

export async function writeBytesAtomic(
  filePath: string,
  bytes: Uint8Array,
  mode?: number,
): Promise<void> {
  const targetPath = await resolveSymlinkTarget(filePath);
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(tmpPath, bytes, mode !== undefined ? { mode, flush: true } : { flush: true });
    if (mode !== undefined && process.platform !== "win32") {
      await chmod(tmpPath, mode);
    }
    await renameWithRetry(tmpPath, targetPath);
  } catch (cause) {
    await unlink(tmpPath).catch(() => {});
    throw fsError(targetPath, "writing file atomically", cause);
  }
}

export interface WriteIfChangedResult {
  path: string;
  written: boolean;
  bytes: number;
}

/**
 * Writes Canonical JSON atomically ONLY when the serialized bytes differ from the existing file.
 * Preserves mtime and prevents spurious Git noise on idempotent re-syncs.
 */
export async function writeCanonicalJsonIfChanged(
  filePath: string,
  value: unknown,
  mode?: number,
): Promise<WriteIfChangedResult> {
  const serialized = canonicalJson(value);
  const targetBytes = Buffer.from(serialized, "utf8");

  try {
    const existing = await readFile(filePath);
    if (existing.equals(targetBytes)) {
      return { path: filePath, written: false, bytes: targetBytes.byteLength };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw fsError(filePath, "reading existing file for comparison", err);
    }
  }

  await writeBytesAtomic(filePath, targetBytes, mode);
  return { path: filePath, written: true, bytes: targetBytes.byteLength };
}

/**
 * Reads a JSON object from disk, returning `null` ONLY on `ENOENT`.
 * Corrupt JSON or I/O errors throw structured PubKitErrors rather than silently overwriting user data.
 */
export async function readJsonObjectOrNull(filePath: string): Promise<Record<string, unknown> | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    throw fsError(filePath, "reading JSON file", err);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PubKitError("store.invalid", `File is not valid JSON: ${filePath}`, {
      details: { path: filePath },
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PubKitError("store.invalid", `Expected a JSON object in ${filePath}`, {
      details: { path: filePath },
    });
  }
  return parsed as Record<string, unknown>;
}
