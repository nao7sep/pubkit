/**
 * Deterministic Canonical JSON serialization, safe JSON reading, header checks,
 * and durable atomic write helpers backed by `appkit-ts`.
 * Preserves remote string bytes verbatim (no global NFC mutation on archived content).
 */

import { readFile, realpath, type rename } from "node:fs/promises";
import { checkFileHeader, isRecord } from "appkit-ts/core";
import {
  renameWithRetry as appkitRenameWithRetry,
  tempPathFor,
  writeFileAtomic,
} from "appkit-ts/node";
import { PubKitError, fsError, throwIfAborted } from "./errors.ts";

export { tempPathFor };

/**
 * Atomically renames `srcPath` onto `destPath`, delegating transient Windows NTFS lock
 * retries to `appkit-ts/node`.
 */
export async function renameWithRetry(
  srcPath: string,
  destPath: string,
  options?: {
    signal?: AbortSignal;
    platform?: NodeJS.Platform;
    renameFn?: typeof rename;
  },
): Promise<void> {
  throwIfAborted(options?.signal);
  try {
    await appkitRenameWithRetry(srcPath, destPath, {
      platform: options?.platform,
      renameImpl: options?.renameFn,
      signal: options?.signal,
    });
  } catch (err) {
    if (options?.signal?.aborted) {
      throwIfAborted(options.signal);
    }
    throw err;
  }
}

/**
 * Validates that `doc` is a JSON object carrying `"format": "pubkit/<kind>@1"` (or older),
 * throwing structured `store.invalid` / `store.newerFormat` `PubKitError`s.
 */
export function assertPubKitFileHeader(
  doc: unknown,
  kind: string,
  filePath: string,
  label: string,
  supportedVersion = 1,
): Record<string, unknown> {
  if (!isRecord(doc)) {
    throw new PubKitError("store.invalid", `${label} must be a JSON object: ${filePath}`, {
      details: { path: filePath },
    });
  }
  const check = checkFileHeader(doc, { owner: "pubkit", kind, supportedVersion });
  if (check.status === "newer") {
    throw new PubKitError(
      "store.newerFormat",
      `${label} uses newer unsupported format "${String(doc["format"])}": ${filePath}`,
      { details: { path: filePath, format: doc["format"] } },
    );
  }
  if (check.status === "invalid") {
    const format = doc["format"];
    if (typeof format !== "string") {
      throw new PubKitError(
        "store.invalid",
        `${label} is missing required "format" header ("pubkit/${kind}@${supportedVersion}"): ${filePath}`,
        { details: { path: filePath } },
      );
    }
    throw new PubKitError(
      "store.invalid",
      `Unexpected format "${format}" in ${label} (expected "pubkit/${kind}@${supportedVersion}"): ${filePath}`,
      { details: { path: filePath, format } },
    );
  }
  return doc;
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
  try {
    await writeFileAtomic(targetPath, bytes, { mode, knownChanged: true });
  } catch (cause) {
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
  const targetPath = await resolveSymlinkTarget(filePath);
  // Fail closed if an existing destination cannot be read (other than ENOENT)
  // rather than replacing an unreadable file.
  try {
    const existing = await readFile(targetPath);
    if (existing.equals(targetBytes)) {
      return { path: filePath, written: false, bytes: targetBytes.byteLength };
    }
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw fsError(targetPath, "reading existing file before atomic write", cause);
    }
  }
  try {
    await writeFileAtomic(targetPath, targetBytes, { mode, knownChanged: true });
    return { path: filePath, written: true, bytes: targetBytes.byteLength };
  } catch (cause) {
    throw fsError(targetPath, "writing file atomically", cause);
  }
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
  if (!isRecord(parsed)) {
    throw new PubKitError("store.invalid", `Expected a JSON object in ${filePath}`, {
      details: { path: filePath },
    });
  }
  return parsed;
}
