/**
 * Deterministic Canonical JSON serialization and atomic write-if-changed helpers.
 */

import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fsError } from "./errors.ts";

export function codePointCompare(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function canonicalizeValue(value: unknown): unknown {
  if (typeof value === "string") {
    return value.normalize("NFC");
  }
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
  const out: Record<string, unknown> = {};
  for (const key of sortedKeys) {
    const v = src[key];
    if (v === undefined) continue;
    out[key.normalize("NFC")] = canonicalizeValue(v);
  }
  return out;
}

/**
 * Serializes any JSON-compatible value with recursively sorted keys (Unicode code-point order),
 * NFC-normalized keys and strings, 2-space indentation, LF line endings, and a trailing newline.
 */
export function canonicalJson(value: unknown): string {
  return `${JSON.stringify(canonicalizeValue(value), null, 2)}\n`;
}

export async function writeBytesAtomic(
  filePath: string,
  bytes: Uint8Array,
  mode?: number,
): Promise<void> {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(tmpPath, bytes, mode !== undefined ? { mode } : undefined);
    if (mode !== undefined && process.platform !== "win32") {
      await chmod(tmpPath, mode);
    }
    await rename(tmpPath, filePath);
  } catch (cause) {
    await unlink(tmpPath).catch(() => {});
    throw fsError(filePath, "writing file atomically", cause);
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
