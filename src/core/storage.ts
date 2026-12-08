/**
 * Caller-configurable StorageLayout, deterministic UTC path resolution, sync-state persistence,
 * and shared oldest-to-newest gap-free / pin-safe watermark helpers.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { codePointCompare, writeCanonicalJsonIfChanged } from "./canonical.ts";
import { PubKitError, fsError } from "./errors.ts";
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

const UNSAFE_SEGMENT_RE = /[/\\:\0]|\.\./;

export function assertSafeSegment(name: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed || UNSAFE_SEGMENT_RE.test(trimmed)) {
    throw new PubKitError("args.invalid", `Unsafe path segment for ${name}: "${value}"`, {
      details: { field: name },
    });
  }
  return trimmed;
}

export function resolveStorageLayout(layout: StorageLayout): ResolvedStorageLayout {
  if (!layout.postsDir || layout.postsDir.trim().length === 0) {
    throw new PubKitError("args.invalid", "StorageLayout requires a non-empty postsDir.");
  }
  const postsDir = layout.postsDir.trim();
  const metadataDir = layout.metadataDir?.trim() || undefined;
  const stateFile = layout.stateFile?.trim() || path.join(postsDir, "sync-state.json");
  const mediaDir = layout.mediaDir?.trim() || undefined;
  const imagesDir = layout.imagesDir?.trim() || mediaDir;
  const videosDir = layout.videosDir?.trim() || mediaDir;
  const attachmentsDir = layout.attachmentsDir?.trim() || mediaDir;
  const grouping = layout.grouping ?? "ym";

  return {
    postsDir,
    metadataDir,
    stateFile,
    mediaDir,
    imagesDir,
    videosDir,
    attachmentsDir,
    grouping,
    resolvePostPath: layout.resolvePostPath,
    resolveMetadataPath: layout.resolveMetadataPath,
    resolveMediaPath: layout.resolveMediaPath,
  };
}

function utcYearMonthSubdir(createdAt: string | null): string[] {
  const normalized = normalizeUtcTimestamp(createdAt);
  if (!normalized) return ["unknown"];
  const year = normalized.slice(0, 4);
  const month = normalized.slice(5, 7);
  return [year, month];
}

export function resolvePostFilePath(layout: ResolvedStorageLayout, ctx: StoragePathContext): string {
  if (layout.resolvePostPath) {
    return layout.resolvePostPath(ctx);
  }
  const id = assertSafeSegment("postId", ctx.id);
  if (layout.grouping === "flat") {
    return path.join(layout.postsDir, `${id}.json`);
  }
  return path.join(layout.postsDir, ...utcYearMonthSubdir(ctx.createdAt), `${id}.json`);
}

export function resolveMetadataFilePath(
  layout: ResolvedStorageLayout,
  ctx: StoragePathContext,
): string | null {
  if (!layout.metadataDir && !layout.resolveMetadataPath) {
    return null;
  }
  if (layout.resolveMetadataPath) {
    return layout.resolveMetadataPath(ctx);
  }
  const id = assertSafeSegment("postId", ctx.id);
  const base = layout.metadataDir!;
  if (layout.grouping === "flat") {
    return path.join(base, `${id}.meta.json`);
  }
  return path.join(base, ...utcYearMonthSubdir(ctx.createdAt), `${id}.meta.json`);
}

export function resolveMediaFilePath(
  layout: ResolvedStorageLayout,
  ctx: MediaPathContext,
): string | null {
  if (layout.resolveMediaPath) {
    return layout.resolveMediaPath(ctx);
  }
  const targetDir =
    ctx.kind === "image"
      ? layout.imagesDir
      : ctx.kind === "video"
        ? layout.videosDir
        : layout.attachmentsDir;
  if (!targetDir) return null;

  const postId = assertSafeSegment("postId", ctx.postId);
  const mediaId = assertSafeSegment("mediaId", ctx.mediaId);
  const cleanExt = ctx.ext.replace(/^\.+/, "").trim() || "bin";
  assertSafeSegment("ext", cleanExt);

  if (layout.grouping === "flat") {
    return path.join(targetDir, `${postId}-${mediaId}.${cleanExt}`);
  }
  return path.join(targetDir, ...utcYearMonthSubdir(ctx.createdAt), postId, `${mediaId}.${cleanExt}`);
}

export async function readSyncState(stateFile: string, expectedPlatform?: PlatformId): Promise<SyncState | null> {
  let raw: string;
  try {
    raw = await readFile(stateFile, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    throw fsError(stateFile, "reading sync-state.json", err);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new PubKitError("store.invalid", `Sync state file is not valid JSON: ${stateFile}`, {
      cause,
      details: { path: stateFile },
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PubKitError("store.invalid", `Sync state file must be a JSON object: ${stateFile}`);
  }
  const obj = parsed as Record<string, unknown>;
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
  if (expectedPlatform && obj["platform"] !== expectedPlatform) {
    throw new PubKitError(
      "store.invalid",
      `Sync state platform mismatch: expected "${expectedPlatform}", got "${String(obj["platform"])}"`,
    );
  }
  const knownIds = obj["knownIds"];
  if (!Array.isArray(knownIds) || !knownIds.every((id) => typeof id === "string")) {
    throw new PubKitError("store.invalid", `Sync state has invalid knownIds array: ${stateFile}`);
  }

  return {
    format: SYNC_STATE_FORMAT,
    platform: obj["platform"] as PlatformId,
    accountId: typeof obj["accountId"] === "string" ? obj["accountId"] : "",
    newestId: typeof obj["newestId"] === "string" ? obj["newestId"] : null,
    newestCreatedAt:
      typeof obj["newestCreatedAt"] === "string" ? normalizeUtcTimestamp(obj["newestCreatedAt"]) : null,
    lastSyncAt: typeof obj["lastSyncAt"] === "string" ? normalizeUtcTimestamp(obj["lastSyncAt"]) : null,
    knownIds: [...knownIds],
  };
}

export async function writeSyncState(stateFile: string, state: SyncState): Promise<void> {
  const normalized: SyncState = {
    ...state,
    format: SYNC_STATE_FORMAT,
    knownIds: [...new Set(state.knownIds)].sort(codePointCompare),
  };
  await writeCanonicalJsonIfChanged(stateFile, normalized);
}

/**
 * Orders discovered items oldest-to-newest by UTC creation time so interrupted hydration
 * leaves a contiguous archived suffix with zero missed posts on resume.
 */
export function orderOldestFirst<T extends { createdAt: string | null }>(items: readonly T[]): T[] {
  return items
    .map((item, index) => ({
      item,
      index,
      ms: item.createdAt ? Date.parse(item.createdAt) : Number.NEGATIVE_INFINITY,
    }))
    .sort((a, b) => {
      const aValid = Number.isFinite(a.ms);
      const bValid = Number.isFinite(b.ms);
      if (aValid && bValid && a.ms !== b.ms) return a.ms - b.ms;
      if (aValid !== bValid) return aValid ? 1 : -1;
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
