/**
 * Shared SoC archive sync & metrics-refresh helpers used by all four platform adapters.
 * Guarantees:
 * - Safe merge on refresh (never wipes archived metrics, media sha256/bytes/mimeType/localPath)
 * - Corrupt on-disk files throw `store.invalid` instead of being silently overwritten with stubs
 * - `downloadMedia: true` fails fast if no media directory is configured
 * - Per-item media/metrics error isolation so one permanently failing asset never blocks newer posts
 * - Zero-diff `sync-state.json` on no-op syncs
 */

import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { codePointCompare, readJsonObjectOrNull, writeCanonicalJsonIfChanged } from "./canonical.ts";
import { PubKitError, isPubKitError, throwIfAborted } from "./errors.ts";
import type { HttpTransport } from "./http.ts";
import {
  hasConfiguredMediaDir,
  orderOldestFirst,
  readSyncState,
  resolveMediaFilePath,
  resolveMetadataFilePath,
  resolvePostFilePath,
  resolveStorageLayout,
  toPosixRelativePath,
  updateUtcWatermark,
  writeSyncState,
} from "./storage.ts";
import {
  SYNC_STATE_FORMAT,
  type MediaKind,
  type PlatformId,
  type ResolvedStorageLayout,
  type StorageLayout,
  type SyncItemError,
  type SyncState,
} from "./types.ts";

export interface SyncableMediaItem {
  id: string;
  kind: MediaKind;
  ext: string;
  downloadUrl?: string;
  expectedBytes?: number;
  localPath?: string;
  sha256?: string;
  bytes?: number;
  mimeType?: string;
}

export interface MergedMediaResult<TMedia> {
  media: TMedia[];
  downloaded: number;
  skipped: number;
  unavailable: number;
  errors: SyncItemError[];
}

export function isFatalSyncError(err: unknown): boolean {
  if (!isPubKitError(err)) return false;
  return (
    err.code === "cancelled" ||
    err.code === "auth.missing" ||
    err.code === "auth.failed" ||
    err.code === "auth.scopeMissing" ||
    err.code === "api.rateLimited" ||
    err.code === "store.invalid" ||
    err.code === "store.newerFormat" ||
    err.code === "fs.failed"
  );
}

export function validateDownloadMediaOption(layout: ResolvedStorageLayout, downloadMedia?: boolean): boolean {
  const hasDir = hasConfiguredMediaDir(layout);
  if (downloadMedia === true && !hasDir) {
    throw new PubKitError(
      "args.invalid",
      "downloadMedia is true, but no media directory (--dir, --media-dir, --images-dir, or --videos-dir) is configured.",
    );
  }
  return downloadMedia ?? hasDir;
}

/**
 * Downloads missing media assets while preserving existing on-disk `sha256`, `bytes`, `mimeType`,
 * and `localPath` from prior archived metadata on re-syncs.
 */
export async function archiveMediaList<TMedia extends Record<string, unknown>>(params: {
  postId: string;
  createdAt: string | null;
  scope?: string;
  items: readonly TMedia[];
  existingItems?: readonly Record<string, unknown>[];
  layout: ResolvedStorageLayout;
  http: HttpTransport;
  getDescriptor: (item: TMedia) => SyncableMediaItem;
  stripVolatile?: (item: TMedia) => TMedia;
  signal?: AbortSignal;
}): Promise<MergedMediaResult<TMedia>> {
  const existingById = new Map<string, Record<string, unknown>>();
  for (const prev of params.existingItems ?? []) {
    const key = String(prev["mediaKey"] ?? prev["cid"] ?? prev["id"] ?? "");
    if (key) existingById.set(key, prev);
  }

  const out: TMedia[] = [];
  let downloaded = 0;
  let skipped = 0;
  let unavailable = 0;
  const errors: SyncItemError[] = [];

  for (const item of params.items) {
    throwIfAborted(params.signal);
    const desc = params.getDescriptor(item);
    const prev = existingById.get(desc.id);
    const cleanBase = params.stripVolatile ? params.stripVolatile(item) : { ...item };

    const destPath = resolveMediaFilePath(params.layout, {
      postId: params.postId,
      mediaId: desc.id,
      kind: desc.kind,
      ext: desc.ext,
      createdAt: params.createdAt,
      scope: params.scope,
    });

    if (!destPath) {
      out.push(mergePreservedMediaFields(cleanBase, prev));
      continue;
    }

    let exists = false;
    try {
      await access(destPath);
      exists = true;
    } catch {
      exists = false;
    }

    if (exists) {
      skipped += 1;
      const rel = toPosixRelativePath(params.layout.postsDir, destPath);
      const merged = mergePreservedMediaFields({ ...cleanBase, localPath: rel }, prev);
      if (merged["sha256"] === undefined || merged["bytes"] === undefined) {
        try {
          const buf = await readFile(destPath);
          const digest = createHash("sha256").update(buf).digest("hex");
          out.push({
            ...merged,
            sha256: typeof merged["sha256"] === "string" ? merged["sha256"] : digest,
            bytes: typeof merged["bytes"] === "number" ? merged["bytes"] : buf.byteLength,
          });
          continue;
        } catch {
          // Fall through with merged fields if file became unreadable concurrently.
        }
      }
      out.push(merged);
      continue;
    }

    if (!desc.downloadUrl) {
      unavailable += 1;
      out.push(mergePreservedMediaFields(cleanBase, prev));
      continue;
    }

    try {
      const dl = await params.http.downloadBinaryAtomic(desc.downloadUrl, destPath, {
        expectedBytes: desc.expectedBytes,
        signal: params.signal,
      });
      downloaded += 1;
      const rel = toPosixRelativePath(params.layout.postsDir, destPath);
      out.push({
        ...cleanBase,
        localPath: rel,
        sha256: dl.sha256,
        bytes: dl.bytes,
        ...(dl.mimeType && !cleanBase["mimeType"] ? { mimeType: dl.mimeType } : {}),
      });
    } catch (err) {
      if (isFatalSyncError(err)) throw err;
      const pk = isPubKitError(err) ? err : new PubKitError("api.http", String(err));
      errors.push({ id: params.postId, stage: "media", code: pk.code, message: pk.message });
      out.push(mergePreservedMediaFields(cleanBase, prev));
    }
  }

  return { media: out, downloaded, skipped, unavailable, errors };
}

export function mergePreservedMediaFields<T extends Record<string, unknown>>(
  fresh: T,
  prev?: Record<string, unknown>,
): T {
  if (!prev) return fresh;
  return {
    ...fresh,
    ...(fresh["localPath"] === undefined && typeof prev["localPath"] === "string"
      ? { localPath: prev["localPath"] }
      : {}),
    ...(fresh["sha256"] === undefined && typeof prev["sha256"] === "string" ? { sha256: prev["sha256"] } : {}),
    ...(fresh["bytes"] === undefined && typeof prev["bytes"] === "number" ? { bytes: prev["bytes"] } : {}),
    ...(fresh["mimeType"] === undefined && typeof prev["mimeType"] === "string"
      ? { mimeType: prev["mimeType"] }
      : {}),
  };
}

/**
 * Preserves archived `localPath`, `sha256`, `bytes`, and `mimeType` across `--refresh-existing`
 * runs even when media downloading is disabled (`wantMedia: false`) or when the upstream API
 * omits media entries (e.g. Threads omitting `media_url` on a refresh).
 */
export function mergeExistingMediaList<TMedia extends Record<string, unknown>>(
  freshItems: readonly TMedia[],
  existingItems?: readonly Record<string, unknown>[],
  getKey?: (item: Record<string, unknown>) => string,
): TMedia[] {
  const keyFn =
    getKey ?? ((obj: Record<string, unknown>) => String(obj["mediaKey"] ?? obj["cid"] ?? obj["id"] ?? ""));
  if (freshItems.length === 0 && existingItems && existingItems.length > 0) {
    return existingItems.map((prev) => ({ ...prev }) as TMedia);
  }
  if (!existingItems || existingItems.length === 0) {
    return freshItems.map((item) => ({ ...item }));
  }
  const prevByKey = new Map<string, Record<string, unknown>>();
  for (const prev of existingItems) {
    const k = keyFn(prev);
    if (k) prevByKey.set(k, prev);
  }
  return freshItems.map((item) => {
    const k = keyFn(item);
    return mergePreservedMediaFields({ ...item }, k ? prevByKey.get(k) : undefined);
  });
}

export interface RunArchiveSyncParams<TItem> {
  platform: PlatformId;
  accountId: string;
  scope?: string;
  storageInput: StorageLayout;
  fullSync?: boolean;
  refreshExisting?: boolean;
  downloadMedia?: boolean;
  now: () => number;
  signal?: AbortSignal;
  /** Platform-specific fetch callback; receives loaded state & layout so X can use `sinceId` when appropriate. */
  fetchItems: (ctx: {
    existingState: SyncState | null;
    layout: ResolvedStorageLayout;
    wantMedia: boolean;
  }) => Promise<{
    items: TItem[];
    pagesFetched: number;
    hasMore: boolean;
    nextCursor: string | null;
    /** True when the caller supplied an explicit bounded window (`sinceId`/`sinceTime`/`untilTime`) so delta watermark must not jump past an unfetched gap. */
    boundedWindow?: boolean;
  }>;
  getId: (item: TItem) => string;
  getCreatedAt: (item: TItem) => string | null;
  /**
   * Prepares the post + optional metadata objects to write for one item, given any existing
   * on-disk post/meta objects so re-syncs preserve archived metrics/media hashes safely.
   */
  prepareItem: (ctx: {
    item: TItem;
    existingPost: Record<string, unknown> | null;
    existingMeta: Record<string, unknown> | null;
    layout: ResolvedStorageLayout;
    wantMedia: boolean;
  }) => Promise<{
    postObject: Record<string, unknown>;
    metaObject?: Record<string, unknown>;
    mediaDownloaded: number;
    mediaSkipped: number;
    mediaUnavailable: number;
    itemErrors: SyncItemError[];
  }>;
  /** Only X uses `newestId` as `since_id`; other platforms can disable watermark advance when truncated. */
  advanceWatermarkWhenTruncated?: boolean;
}

export interface GenericArchiveSyncResult {
  postsDir: string;
  stateFile: string;
  pagesFetched: number;
  discovered: number;
  written: number;
  unchanged: number;
  skippedKnown: number;
  mediaDownloaded: number;
  mediaSkipped: number;
  mediaUnavailable: number;
  hasMore: boolean;
  nextCursor: string | null;
  itemErrors: SyncItemError[];
  state: SyncState;
}

export async function runArchiveSync<TItem>(
  params: RunArchiveSyncParams<TItem>,
): Promise<GenericArchiveSyncResult> {
  const layout = resolveStorageLayout(params.storageInput);
  const wantMedia = validateDownloadMediaOption(layout, params.downloadMedia);
  const existingState = await readSyncState(layout.stateFile, {
    platform: params.platform,
    accountId: params.accountId,
    scope: params.scope,
  });

  const knownIds = new Set<string>(existingState?.knownIds ?? []);
  const knownTimestamps: Record<string, string> = { ...(existingState?.knownTimestamps ?? {}) };
  let watermark = {
    newestId: existingState?.newestId ?? null,
    newestCreatedAt: existingState?.newestCreatedAt ?? null,
  };

  const fullSync = params.fullSync ?? false;
  const refreshExisting = params.refreshExisting ?? false;

  const fetched = await params.fetchItems({ existingState, layout, wantMedia });

  // Clean separation:
  // - default incremental: skip knownIds
  // - fullSync: walks full window without delta stop, hydrates ONLY missing IDs
  // - refreshExisting: re-fetches & merges already-known IDs too
  const targets: TItem[] = [];
  let skippedKnown = 0;
  for (const item of fetched.items) {
    const id = params.getId(item);
    if (!refreshExisting && knownIds.has(id)) {
      skippedKnown += 1;
      continue;
    }
    targets.push(item);
  }

  const ordered = orderOldestFirst(
    targets.map((item) => ({ item, createdAt: params.getCreatedAt(item) })),
  );

  let written = 0;
  let unchanged = 0;
  let mediaDownloaded = 0;
  let mediaSkipped = 0;
  let mediaUnavailable = 0;
  const itemErrors: SyncItemError[] = [];
  let stateChanged = existingState === null;

  const persistState = async (updateSyncAt: boolean): Promise<SyncState> => {
    const next: SyncState = {
      format: SYNC_STATE_FORMAT,
      platform: params.platform,
      accountId: params.accountId,
      ...(params.scope ? { scope: params.scope } : {}),
      newestId: watermark.newestId,
      newestCreatedAt: watermark.newestCreatedAt,
      // Zero-diff no-op guarantee: only bump lastSyncAt when state or files actually changed.
      lastSyncAt:
        updateSyncAt && (stateChanged || written > 0)
          ? new Date(params.now()).toISOString()
          : (existingState?.lastSyncAt ?? null),
      knownIds: [...knownIds].sort(codePointCompare),
      ...(Object.keys(knownTimestamps).length > 0 ? { knownTimestamps } : {}),
    };
    await writeSyncState(layout.stateFile, next);
    return next;
  };

  // Never advance delta watermark past truncated older pages or explicit bounded windows (prevents S5 / gap skips).
  const canAdvanceWatermark =
    !fetched.boundedWindow && ((params.advanceWatermarkWhenTruncated ?? false) || !fetched.hasMore);

  let watermarkBlocked = false;

  try {
    for (const { item, createdAt } of ordered) {
      throwIfAborted(params.signal);
      const id = params.getId(item);
      const postPath = resolvePostFilePath(layout, { id, createdAt, scope: params.scope });
      const metaPath = resolveMetadataFilePath(layout, { id, createdAt, scope: params.scope });

      const existingPost = await readJsonObjectOrNull(postPath);
      const existingMeta = metaPath ? await readJsonObjectOrNull(metaPath) : null;

      const prepared = await params.prepareItem({
        item,
        existingPost,
        existingMeta,
        layout,
        wantMedia,
      });

      mediaDownloaded += prepared.mediaDownloaded;
      mediaSkipped += prepared.mediaSkipped;
      mediaUnavailable += prepared.mediaUnavailable;
      if (prepared.itemErrors.length > 0) {
        itemErrors.push(...prepared.itemErrors);
        // Only block watermark advance on transient errors; permanent 404/deleted media must not wedge delta sync forever (N3).
        const hasTransientError = prepared.itemErrors.some(
          (e) => e.code !== "api.notFound" && e.code !== "media.processingFailed",
        );
        if (hasTransientError) {
          watermarkBlocked = true;
        }
      }

      if (metaPath && prepared.metaObject) {
        const pRes = await writeCanonicalJsonIfChanged(postPath, prepared.postObject);
        const mRes = await writeCanonicalJsonIfChanged(metaPath, prepared.metaObject);
        if (pRes.written || mRes.written) written += 1;
        else unchanged += 1;
      } else {
        const res = await writeCanonicalJsonIfChanged(postPath, prepared.postObject);
        if (res.written) written += 1;
        else unchanged += 1;
      }

      // Only mark an item as completely known when it had zero per-item media/metrics errors,
      // so transiently failed media or insights are retried on the next run instead of permanently skipped.
      if (prepared.itemErrors.length === 0) {
        if (!knownIds.has(id)) {
          knownIds.add(id);
          stateChanged = true;
        }
        if (createdAt && knownTimestamps[id] !== createdAt) {
          knownTimestamps[id] = createdAt;
          stateChanged = true;
        }
        if (canAdvanceWatermark && !watermarkBlocked) {
          const nextWm = updateUtcWatermark(watermark, { id, createdAt });
          if (nextWm.newestId !== watermark.newestId || nextWm.newestCreatedAt !== watermark.newestCreatedAt) {
            watermark = nextWm;
            stateChanged = true;
          }
        }
      }
    }

    // When a full/untruncated walk completes without transient errors, also advance watermark across
    // already-known newest items (skippedKnown) so `--full-sync` recovery un-stalls after truncation.
    if (canAdvanceWatermark && !watermarkBlocked) {
      for (const item of fetched.items) {
        const id = params.getId(item);
        const createdAt = params.getCreatedAt(item);
        const nextWm = updateUtcWatermark(watermark, { id, createdAt });
        if (nextWm.newestId !== watermark.newestId || nextWm.newestCreatedAt !== watermark.newestCreatedAt) {
          watermark = nextWm;
          stateChanged = true;
        }
      }
    }

    const finalState = await persistState(true);
    return {
      postsDir: layout.postsDir,
      stateFile: layout.stateFile,
      pagesFetched: fetched.pagesFetched,
      discovered: fetched.items.length,
      written,
      unchanged,
      skippedKnown,
      mediaDownloaded,
      mediaSkipped,
      mediaUnavailable,
      hasMore: fetched.hasMore,
      nextCursor: fetched.nextCursor,
      itemErrors,
      state: finalState,
    };
  } catch (err) {
    if (written > 0 || stateChanged) {
      await persistState(false).catch(() => {});
    }
    throw err;
  }
}

/**
 * Safely merges updated metrics into an existing post or metadata file without ever overwriting
 * unreadable/corrupt archive files with partial stubs (fixes S7).
 */
export async function persistRefreshedMetrics(params: {
  layout: ResolvedStorageLayout;
  id: string;
  createdAt: string | null;
  scope?: string;
  metaPatch: Record<string, unknown>;
  inlinePatch: Record<string, unknown>;
  fallbackInlineBase?: Record<string, unknown>;
}): Promise<boolean> {
  const postPath = resolvePostFilePath(params.layout, {
    id: params.id,
    createdAt: params.createdAt,
    scope: params.scope,
  });
  const metaPath = resolveMetadataFilePath(params.layout, {
    id: params.id,
    createdAt: params.createdAt,
    scope: params.scope,
  });

  if (metaPath) {
    const prevMeta = (await readJsonObjectOrNull(metaPath)) ?? {};
    const res = await writeCanonicalJsonIfChanged(metaPath, {
      ...prevMeta,
      ...params.metaPatch,
    });
    return res.written;
  }

  const prevPost = await readJsonObjectOrNull(postPath);
  const base = prevPost ?? params.fallbackInlineBase ?? { id: params.id, createdAt: params.createdAt };
  const res = await writeCanonicalJsonIfChanged(postPath, {
    ...base,
    ...params.inlinePatch,
  });
  return res.written;
}

/**
 * Filters candidate IDs by `recentDays` BEFORE making billed/network API calls using `knownTimestamps`
 * (or optional ID-derived timestamp extractor like X Snowflakes).
 */
export function filterRecentIdsBeforeFetch(
  ids: readonly string[],
  recentDays: number | undefined,
  nowMs: number,
  knownTimestamps?: Record<string, string>,
  deriveTimestampMs?: (id: string) => number | null,
): string[] {
  if (recentDays === undefined) return [...ids];
  const cutoffMs = nowMs - recentDays * 24 * 60 * 60 * 1000;
  return ids.filter((id) => {
    const stored = knownTimestamps?.[id];
    const ms = stored ? Date.parse(stored) : (deriveTimestampMs?.(id) ?? NaN);
    if (!Number.isFinite(ms)) return true; // Keep unknown timestamps so caller can verify
    return ms >= cutoffMs;
  });
}
