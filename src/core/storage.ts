/**
 * Caller-configurable StorageLayout, deterministic UTC path resolution, account/scope-bound sync-state
 * persistence, and shared oldest-to-newest gap-free / pin-safe watermark helpers.
 */

import path from "node:path";
import { codePointCompare, readJsonObjectOrNull, writeCanonicalJsonIfChanged } from "./canonical.ts";
import { PubKitError } from "./errors.ts";
import { normalizeUtcTimestamp } from "./text.ts";
import {
  SYNC_STATE_FORMAT,
  type MediaPathContext,
  type PlatformId,
  type ResolvedStorageLayout,
  type StorageLayout,
  type StoragePathContext,
  type SyncState,
} from "./types.ts";

// Disallow directory separators, NUL, control characters, and traversal segments (`..` or `.`).
const UNSAFE_CHAR_RE = /[/\\\0-\x1f]/;

export function assertSafeSegment(name: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || UNSAFE_CHAR_RE.test(trimmed) || trimmed.includes("..")) {
    throw new PubKitError("args.invalid", `Unsafe path segment for ${name}: "${value}"`, {
      details: { field: name },
    });
  }
  return trimmed;
}

/**
 * Converts a relative filesystem path to POSIX `/` separators so Canonical JSON is identical across OSes.
 */
export function toPosixRelativePath(fromDir: string, toPath: string): string {
  return path.relative(fromDir, toPath).split(path.sep).join("/");
}

export function resolveStorageLayout(layout: StorageLayout): ResolvedStorageLayout {
  if (layout.dir !== undefined && layout.dir.trim().length === 0) {
    throw new PubKitError("args.invalid", "StorageLayout dir cannot be empty.");
  }
  const rootDir = layout.dir?.trim() || undefined;
  const postsDir = layout.postsDir?.trim() || (rootDir ? path.join(rootDir, "posts") : "");
  if (!postsDir) {
    throw new PubKitError("args.invalid", "StorageLayout requires a non-empty dir or postsDir.");
  }
  const metadataDir = layout.metadataDir?.trim() || (rootDir ? path.join(rootDir, "meta") : undefined);
  const stateFile =
    layout.stateFile?.trim() ||
    (rootDir ? path.join(rootDir, "sync-state.json") : path.join(postsDir, "sync-state.json"));
  const mediaDir = layout.mediaDir?.trim() || (rootDir ? path.join(rootDir, "media") : undefined);
  const imagesDir = layout.imagesDir?.trim() || mediaDir;
  const videosDir = layout.videosDir?.trim() || mediaDir;
  const grouping = layout.grouping ?? "ym";

  return {
    postsDir,
    metadataDir,
    stateFile,
    mediaDir,
    imagesDir,
    videosDir,
    grouping,
  };
}

export function hasConfiguredMediaDir(layout: ResolvedStorageLayout): boolean {
  return Boolean(layout.mediaDir || layout.imagesDir || layout.videosDir);
}

function utcYearMonthSubdir(createdAt: string | null): string[] {
  const normalized = normalizeUtcTimestamp(createdAt);
  if (!normalized) return ["unknown"];
  return [normalized.slice(0, 4), normalized.slice(5, 7)];
}

function scopePrefix(scope?: string): string[] {
  if (!scope) return [];
  return [assertSafeSegment("scope", scope)];
}

export function resolvePostFilePath(layout: ResolvedStorageLayout, ctx: StoragePathContext): string {
  const id = assertSafeSegment("postId", ctx.id);
  const sub = scopePrefix(ctx.scope);
  if (layout.grouping === "flat") {
    return path.join(layout.postsDir, ...sub, `${id}.json`);
  }
  return path.join(layout.postsDir, ...sub, ...utcYearMonthSubdir(ctx.createdAt), `${id}.json`);
}

export function resolveMetadataFilePath(
  layout: ResolvedStorageLayout,
  ctx: StoragePathContext,
): string | null {
  if (!layout.metadataDir) {
    return null;
  }
  const id = assertSafeSegment("postId", ctx.id);
  const sub = scopePrefix(ctx.scope);
  const sameDir = path.resolve(layout.metadataDir) === path.resolve(layout.postsDir);
  const fileName = sameDir ? `${id}-meta.json` : `${id}.json`;
  if (layout.grouping === "flat") {
    return path.join(layout.metadataDir, ...sub, fileName);
  }
  return path.join(layout.metadataDir, ...sub, ...utcYearMonthSubdir(ctx.createdAt), fileName);
}

export function resolveMediaFilePath(
  layout: ResolvedStorageLayout,
  ctx: MediaPathContext,
): string | null {
  const targetDir = ctx.kind === "image" ? layout.imagesDir : layout.videosDir;
  if (!targetDir) return null;

  const postId = assertSafeSegment("postId", ctx.postId);
  const mediaId = assertSafeSegment("mediaId", ctx.mediaId);
  const cleanExt = ctx.ext.replace(/^\.+/, "").trim() || "bin";
  assertSafeSegment("ext", cleanExt);
  const sub = scopePrefix(ctx.scope);
  const fileName = mediaId === postId ? `${postId}.${cleanExt}` : `${postId}-${mediaId}.${cleanExt}`;

  if (layout.grouping === "flat") {
    return path.join(targetDir, ...sub, fileName);
  }
  return path.join(targetDir, ...sub, ...utcYearMonthSubdir(ctx.createdAt), fileName);
}

export interface ReadSyncStateOptions {
  platform?: PlatformId;
  accountId?: string;
  scope?: string;
}

export async function readSyncState(
  stateFile: string,
  expected?: PlatformId | ReadSyncStateOptions,
): Promise<SyncState | null> {
  const opts: ReadSyncStateOptions =
    typeof expected === "string" ? { platform: expected } : (expected ?? {});

  const obj = await readJsonObjectOrNull(stateFile);
  if (!obj) return null;

  const format = obj["format"];
  if (typeof format !== "string") {
    throw new PubKitError("store.invalid", `Sync state file is missing format header: ${stateFile}`);
  }
  const match = /^pubkit\/sync-state@([1-9][0-9]*)$/.exec(format);
  if (!match) {
    throw new PubKitError("store.invalid", `Unexpected sync state format "${format}": ${stateFile}`);
  }
  if (Number(match[1]) > 1) {
    throw new PubKitError("store.newerFormat", `Sync state uses newer format "${format}": ${stateFile}`);
  }
  if (opts.platform && obj["platform"] !== opts.platform) {
    throw new PubKitError(
      "store.invalid",
      `Sync state platform mismatch: expected "${opts.platform}", got "${String(obj["platform"])}"`,
    );
  }
  const storedAccountId = typeof obj["accountId"] === "string" ? obj["accountId"] : "";
  if (opts.accountId !== undefined && storedAccountId !== opts.accountId) {
    throw new PubKitError(
      "store.invalid",
      `Sync state account mismatch for ${stateFile}: expected "${opts.accountId}", got "${storedAccountId}". Use a separate --state-file per account.`,
    );
  }
  const storedScope = typeof obj["scope"] === "string" ? obj["scope"] : undefined;
  if (opts.scope !== storedScope) {
    throw new PubKitError(
      "store.invalid",
      `Sync state scope mismatch for ${stateFile}: expected "${opts.scope ?? "(default)"}", got "${storedScope ?? "(default)"}". Use a separate --state-file per collection.`,
    );
  }

  const knownIds = obj["knownIds"];
  if (!Array.isArray(knownIds) || !knownIds.every((id) => typeof id === "string")) {
    throw new PubKitError("store.invalid", `Sync state has invalid knownIds array: ${stateFile}`);
  }

  let knownTimestamps: Record<string, string> | undefined;
  if (obj["knownTimestamps"] && typeof obj["knownTimestamps"] === "object" && !Array.isArray(obj["knownTimestamps"])) {
    knownTimestamps = {};
    for (const [k, v] of Object.entries(obj["knownTimestamps"] as Record<string, unknown>)) {
      const norm = normalizeUtcTimestamp(v);
      if (norm) knownTimestamps[k] = norm;
    }
  }

  return {
    format: SYNC_STATE_FORMAT,
    platform: obj["platform"] as PlatformId,
    accountId: storedAccountId,
    ...(storedScope ? { scope: storedScope } : {}),
    newestId: typeof obj["newestId"] === "string" ? obj["newestId"] : null,
    newestCreatedAt:
      typeof obj["newestCreatedAt"] === "string" ? normalizeUtcTimestamp(obj["newestCreatedAt"]) : null,
    lastSyncAt: typeof obj["lastSyncAt"] === "string" ? normalizeUtcTimestamp(obj["lastSyncAt"]) : null,
    knownIds: [...knownIds],
    ...(knownTimestamps && Object.keys(knownTimestamps).length > 0 ? { knownTimestamps } : {}),
  };
}

export async function writeSyncState(stateFile: string, state: SyncState): Promise<void> {
  const normalized: SyncState = {
    format: SYNC_STATE_FORMAT,
    platform: state.platform,
    accountId: state.accountId,
    ...(state.scope ? { scope: state.scope } : {}),
    newestId: state.newestId,
    newestCreatedAt: state.newestCreatedAt,
    lastSyncAt: state.lastSyncAt,
    knownIds: [...new Set(state.knownIds)].sort(codePointCompare),
    ...(state.knownTimestamps && Object.keys(state.knownTimestamps).length > 0
      ? { knownTimestamps: state.knownTimestamps }
      : {}),
  };
  await writeCanonicalJsonIfChanged(stateFile, normalized);
}

/**
 * Orders discovered items oldest-to-newest by UTC creation time so interrupted hydration
 * leaves a contiguous archived suffix with zero missed posts on resume.
 * Undated items (`createdAt === null`) sort last so they never jump ahead of older dated items.
 */
export function orderOldestFirst<T extends { createdAt: string | null }>(items: readonly T[]): T[] {
  return items
    .map((item, index) => ({
      item,
      index,
      ms: item.createdAt ? Date.parse(item.createdAt) : Number.POSITIVE_INFINITY,
    }))
    .sort((a, b) => {
      const aValid = Number.isFinite(a.ms);
      const bValid = Number.isFinite(b.ms);
      if (aValid && bValid && a.ms !== b.ms) return a.ms - b.ms;
      if (aValid !== bValid) return aValid ? -1 : 1;
      return b.index - a.index;
    })
    .map((entry) => entry.item);
}

/**
 * Computes the pin-safe UTC-maximum watermark across archived items without trusting items[0].
 */
export function updateUtcWatermark(
  current: { newestId: string | null; newestCreatedAt: string | null },
  candidate: { id: string; createdAt: string | null },
): { newestId: string | null; newestCreatedAt: string | null } {
  const normCandidate = normalizeUtcTimestamp(candidate.createdAt);
  if (normCandidate) {
    const candidateMs = Date.parse(normCandidate);
    const currentMs = current.newestCreatedAt ? Date.parse(current.newestCreatedAt) : Number.NEGATIVE_INFINITY;
    if (!Number.isFinite(currentMs) || candidateMs > currentMs) {
      return { newestId: candidate.id, newestCreatedAt: normCandidate };
    }
    return current;
  }
  if (current.newestId === null) {
    return { newestId: candidate.id, newestCreatedAt: null };
  }
  return current;
}
