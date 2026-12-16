/**
 * Meta Instagram Graph API client (Facebook Login on `graph.facebook.com` + `rupload.facebook.com`).
 * Uses shared Meta Graph helpers, archive sync, and post-April 2025 unified `views` Insights.
 */

import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import {
  HttpTransport,
  PubKitError,
  archiveMediaList,
  collectCredentialSecrets,
  filterRecentIdsBeforeFetch,
  isFatalSyncError,
  isPubKitError,
  mergeExistingMediaList,
  normalizeUtcTimestamp,
  persistRefreshedMetrics,
  prepareOutboundVideo,
  readSyncState,
  resolveStorageLayout,
  runArchiveSync,
  sleep as defaultSleep,
  stripVolatileUrlQuery,
  throwIfAborted,
  type StorageLayout,
  type SyncItemError,
  type ValidationResult,
} from "../../core/index.ts";
import {
  classifyMetaGraphError,
  extFromMediaUrl,
  parseMetaInsightsMap,
  requestMetaGraph,
} from "../meta/graph.ts";
import type {
  InstagramActivityOptions,
  InstagramClientOptions,
  InstagramFeedResult,
  InstagramMediaRecord,
  InstagramMetrics,
  InstagramPostInput,
  InstagramPostRecord,
  InstagramRefreshMetricsOptions,
  InstagramRefreshMetricsResult,
  InstagramSyncOptions,
  InstagramSyncResult,
} from "./types.ts";
import {
  IG_MAX_CAROUSEL_VIDEO_BYTES,
  IG_MAX_REEL_BYTES,
  validateInstagramPost,
} from "./validate.ts";

const DEFAULT_API_VERSION = "v25.0";

const IG_MEDIA_FIELDS = [
  "id",
  "caption",
  "media_type",
  "media_product_type",
  "media_url",
  "thumbnail_url",
  "permalink",
  "timestamp",
  "username",
  "like_count",
  "comments_count",
  "children{id,media_type,media_url,thumbnail_url}",
].join(",");

function normalizeIgMedia(raw: Record<string, unknown>, mediaUrlRequested: boolean): InstagramMediaRecord[] {
  const out: InstagramMediaRecord[] = [];
  const children = (raw["children"] as { data?: Array<Record<string, unknown>> } | undefined)?.data;

  if (Array.isArray(children) && children.length > 0) {
    for (const child of children) {
      const id = String(child["id"] ?? "");
      if (!id) continue;
      const mt = String(child["media_type"] ?? "").toUpperCase();
      const kind: "image" | "video" = mt === "VIDEO" ? "video" : "image";
      const downloadUrl = typeof child["media_url"] === "string" ? child["media_url"] : undefined;
      out.push({
        id,
        kind,
        ...(downloadUrl
          ? { canonicalUrl: stripVolatileUrlQuery(downloadUrl), downloadUrl }
          : mediaUrlRequested
            ? { mediaUnavailableReason: "licensed_audio_or_restricted" }
            : {}),
      });
    }
    return out;
  }

  const id = String(raw["id"] ?? "");
  const mt = String(raw["media_type"] ?? "").toUpperCase();
  const kind: "image" | "video" = mt === "VIDEO" || mt === "REELS" ? "video" : "image";
  const downloadUrl = typeof raw["media_url"] === "string" ? raw["media_url"] : undefined;
  if (id && (downloadUrl || mediaUrlRequested)) {
    out.push({
      id,
      kind,
      ...(downloadUrl
        ? { canonicalUrl: stripVolatileUrlQuery(downloadUrl), downloadUrl }
        : { mediaUnavailableReason: "licensed_audio_or_restricted" }),
    });
  }
  return out;
}

function normalizeIgPost(
  raw: Record<string, unknown>,
  options: { mediaUrlRequested?: boolean } = {},
): InstagramPostRecord {
  const media = normalizeIgMedia(raw, options.mediaUrlRequested ?? true);
  return {
    id: String(raw["id"] ?? ""),
    mediaType: String(raw["media_type"] ?? "IMAGE"),
    ...(typeof raw["media_product_type"] === "string" ? { mediaProductType: raw["media_product_type"] } : {}),
    ...(typeof raw["permalink"] === "string" ? { permalink: raw["permalink"] } : {}),
    ...(typeof raw["username"] === "string" ? { username: raw["username"] } : {}),
    ...(typeof raw["caption"] === "string" ? { caption: raw["caption"] } : {}),
    timestamp: normalizeUtcTimestamp(raw["timestamp"]),
    ...(typeof raw["like_count"] === "number" ? { likeCount: raw["like_count"] } : {}),
    ...(typeof raw["comments_count"] === "number" ? { commentsCount: raw["comments_count"] } : {}),
    ...(media.length > 0 ? { media } : {}),
  };
}

export class InstagramClient {
  private readonly credentials: InstagramClientOptions["credentials"];
  private readonly apiVersion: string;
  private readonly graphBaseUrl: string;
  private readonly ruploadBaseUrl: string;
  private readonly hashtagPolicy: NonNullable<InstagramClientOptions["hashtagPolicy"]>;
  private readonly http: HttpTransport;
  private readonly uploadTimeoutMs: number;
  private readonly logger?: InstagramClientOptions["logger"];
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(options: InstagramClientOptions) {
    this.credentials = options.credentials;
    this.apiVersion = options.apiVersion ?? DEFAULT_API_VERSION;
    this.graphBaseUrl = (options.graphBaseUrl ?? `https://graph.facebook.com/${this.apiVersion}`).replace(/\/+$/, "");
    this.ruploadBaseUrl = (
      options.ruploadBaseUrl ?? `https://rupload.facebook.com/ig-api-upload/${this.apiVersion}`
    ).replace(/\/+$/, "");
    this.hashtagPolicy = options.hashtagPolicy ?? "warn-5";
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.uploadTimeoutMs = options.timeoutMs ?? 300_000;
    const secrets = collectCredentialSecrets(options.credentials);
    options.logger?.addSecrets(secrets);
    this.http = new HttpTransport({
      fetch: options.fetch,
      defaultTimeoutMs: options.timeoutMs,
      logger: options.logger,
      secrets,
      now: this.now,
    });
  }

  get igUserId(): string {
    return this.credentials.account.igUserId;
  }

  validatePost(input: InstagramPostInput, options?: { checkFiles?: boolean }): ValidationResult {
    return validateInstagramPost(input, {
      hashtagPolicy: this.hashtagPolicy,
      checkFiles: options?.checkFiles,
    });
  }

  private async requestGraph<T>(
    method: "GET" | "POST" | "DELETE",
    endpoint: string,
    params?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<{ data: T; rateLimit?: InstagramFeedResult["rateLimit"] }> {
    const token = this.credentials.auth.accessToken;
    return requestMetaGraph<T>({
      platformLabel: "Instagram",
      graphBaseUrl: this.graphBaseUrl,
      method,
      endpoint,
      token,
      queryOrBody: params,
      http: this.http,
      signal,
    });
  }

  private async uploadResumableVideo(
    containerId: string,
    filePath: string,
    options: { maxBytes: number; rawMedia?: boolean },
    signal?: AbortSignal,
  ): Promise<void> {
    const token = this.credentials.auth.accessToken;
    const prepared = await prepareOutboundVideo(filePath, {
      maxBytes: options.maxBytes,
      rawMedia: options.rawMedia,
      allowMovFallback: true,
      signal,
    });
    try {
      const bodyStream = Readable.toWeb(createReadStream(prepared.path)) as ReadableStream;

      const res = await this.http.requestJson<{ success?: boolean; debug_info?: Record<string, unknown> }>(
        `${this.ruploadBaseUrl}/${encodeURIComponent(containerId)}`,
        {
          method: "POST",
          headers: {
            Authorization: `OAuth ${token}`,
            offset: "0",
            file_size: String(prepared.bytes),
            "Content-Length": String(prepared.bytes),
            "Content-Type": "application/octet-stream",
          },
          body: bodyStream,
          timeoutMs: this.uploadTimeoutMs,
          signal,
        },
      );
      if (res.status < 200 || res.status >= 300 || res.data?.success === false) {
        throw classifyMetaGraphError("Instagram", res.status, res.data, this.http.getSecrets(), res.rateLimit);
      }
    } finally {
      await prepared.cleanup();
    }
  }

  private async pollContainer(containerId: string, signal?: AbortSignal): Promise<void> {
    let consecutiveTransient = 0;
    for (let attempt = 0; attempt < 150; attempt += 1) {
      try {
        const { data } = await this.requestGraph<Record<string, unknown>>(
          "GET",
          `/${encodeURIComponent(containerId)}`,
          { fields: "id,status_code,status" },
          signal,
        );
        consecutiveTransient = 0;
        const code = String(data["status_code"] ?? "").toUpperCase();
        if (code === "FINISHED" || code === "PUBLISHED") return;
        if (code === "ERROR" || code === "EXPIRED") {
          throw new PubKitError(
            "media.processingFailed",
            `Instagram media container ${containerId} failed (${code}): ${String(data["status"] ?? "unknown")}`,
            { details: { containerId, statusCode: code } },
          );
        }
      } catch (err) {
        const transient =
          isPubKitError(err) &&
          (err.code === "api.network" ||
            err.code === "api.timeout" ||
            (err.code === "api.http" && (err.httpStatus ?? 0) >= 500));
        if (!transient || consecutiveTransient >= 2) throw err;
        consecutiveTransient += 1;
      }
      await this.sleep(2_000, signal);
    }
    throw new PubKitError("api.timeout", `Timed out waiting for Instagram container ${containerId}.`, {
      details: { containerId },
    });
  }

  async post(input: InstagramPostInput, signal?: AbortSignal): Promise<InstagramPostRecord> {
    const check = this.validatePost(input, { checkFiles: true });
    if (!check.valid) {
      const msg = check.issues
        .filter((i) => i.severity === "error")
        .map((i) => i.message)
        .join("; ");
      throw new PubKitError("validation.failed", `Instagram post validation failed: ${msg}`, {
        details: { issues: check.issues },
      });
    }

    const caption = check.normalizedText!;
    let containerId: string;

    if (input.kind === "carousel") {
      const childIds: string[] = [];
      for (const item of input.carouselItems!) {
        const cParams: Record<string, string> = { is_carousel_item: "true" };
        if (item.mediaType === "IMAGE") {
          cParams["image_url"] = item.imageUrl!;
          if (item.altText) cParams["alt_text"] = item.altText;
        } else {
          cParams["media_type"] = "VIDEO";
          if (item.videoPath) {
            cParams["upload_type"] = "resumable";
          } else {
            cParams["video_url"] = item.videoUrl!;
          }
        }
        const { data: child } = await this.requestGraph<{ id?: string }>(
          "POST",
          `/${encodeURIComponent(this.igUserId)}/media`,
          cParams,
          signal,
        );
        if (!child?.id) throw new PubKitError("api.http", "Instagram carousel child creation failed.");
        if (item.mediaType === "VIDEO" && item.videoPath) {
          await this.uploadResumableVideo(
            child.id,
            item.videoPath,
            { maxBytes: IG_MAX_CAROUSEL_VIDEO_BYTES, rawMedia: input.rawMedia },
            signal,
          );
        }
        await this.pollContainer(child.id, signal);
        childIds.push(child.id);
      }

      const parentParams: Record<string, string> = {
        media_type: "CAROUSEL",
        children: childIds.join(","),
      };
      if (caption.length > 0) parentParams["caption"] = caption;
      if (input.locationId) parentParams["location_id"] = input.locationId;
      if (input.collaborators?.length) parentParams["collaborators"] = JSON.stringify(input.collaborators);

      const { data: parent } = await this.requestGraph<{ id?: string }>(
        "POST",
        `/${encodeURIComponent(this.igUserId)}/media`,
        parentParams,
        signal,
      );
      if (!parent?.id) throw new PubKitError("api.http", "Instagram carousel parent creation failed.");
      containerId = parent.id;
    } else {
      const params: Record<string, string> = {};
      if (caption.length > 0) params["caption"] = caption;
      if (input.locationId) params["location_id"] = input.locationId;
      if (input.collaborators?.length) params["collaborators"] = JSON.stringify(input.collaborators);
      if (input.userTags?.length) params["user_tags"] = JSON.stringify(input.userTags);

      if (input.kind === "photo") {
        params["image_url"] = input.imageUrl!;
        if (input.altText) params["alt_text"] = input.altText;
      } else if (input.kind === "reel" || input.kind === "trial-reel") {
        params["media_type"] = "REELS";
        if (input.videoPath) {
          params["upload_type"] = "resumable";
        } else {
          params["video_url"] = input.videoUrl!;
        }
        if (input.coverUrl) params["cover_url"] = input.coverUrl;
        if (input.thumbOffsetMs !== undefined) params["thumb_offset"] = String(input.thumbOffsetMs);
        if (input.shareToFeed !== undefined) params["share_to_feed"] = String(input.shareToFeed);
        if (input.kind === "trial-reel") {
          params["trial_params"] = JSON.stringify({
            graduation_strategy: input.trialGraduationStrategy!,
          });
        }
      }

      const { data: created } = await this.requestGraph<{ id?: string }>(
        "POST",
        `/${encodeURIComponent(this.igUserId)}/media`,
        params,
        signal,
      );
      if (!created?.id) throw new PubKitError("api.http", "Instagram media container creation failed.");
      containerId = created.id;

      if (input.videoPath) {
        await this.uploadResumableVideo(
          containerId,
          input.videoPath,
          { maxBytes: IG_MAX_REEL_BYTES, rawMedia: input.rawMedia },
          signal,
        );
      }
    }

    await this.pollContainer(containerId, signal);

    let pub: { id?: string };
    try {
      const res = await this.requestGraph<{ id?: string }>(
        "POST",
        `/${encodeURIComponent(this.igUserId)}/media_publish`,
        { creation_id: containerId },
        signal,
      );
      pub = res.data;
    } catch (err) {
      if (isPubKitError(err)) {
        throw new PubKitError(err.code, `${err.message} (containerId=${containerId})`, {
          httpStatus: err.httpStatus,
          rateLimit: err.rateLimit,
          details: { ...(err.details ?? {}), containerId },
        });
      }
      throw err;
    }
    if (!pub?.id) {
      throw new PubKitError("api.http", `Instagram media_publish response missing id (containerId=${containerId}).`, {
        details: { containerId },
      });
    }

    this.logger?.info("instagram.post.created", "Published Instagram media", { id: pub.id, kind: input.kind });

    // Isolate optional post-publish firstComment so a failure never hides the already-published pub.id.
    let firstCommentId: string | undefined;
    let firstCommentError: { code: string; message: string } | undefined;
    if (input.firstComment?.trim()) {
      try {
        const delay = input.firstCommentDelayMs ?? 2_000;
        if (delay > 0) await this.sleep(delay, signal);
        const comment = await this.postFirstComment(pub.id, input.firstComment.trim(), signal);
        firstCommentId = comment.id;
      } catch (err) {
        const pk = isPubKitError(err) ? err : new PubKitError("api.http", String(err));
        this.logger?.error(
          "instagram.first_comment.failed",
          `Instagram media ${pub.id} published, but firstComment failed`,
          { id: pub.id, code: pk.code },
          pk,
        );
        firstCommentError = { code: pk.code, message: pk.message };
      }
    }

    return {
      id: pub.id,
      mediaType: input.kind.toUpperCase(),
      ...(caption.length > 0 ? { caption } : {}),
      timestamp: new Date(this.now()).toISOString(),
      ...(firstCommentId ? { firstCommentId } : {}),
      ...(firstCommentError ? { firstCommentError } : {}),
    };
  }

  async delete(mediaId: string, signal?: AbortSignal): Promise<{ id: string; deleted: boolean }> {
    const cleanId = mediaId.trim();
    if (!/^[A-Za-z0-9_-]+$/.test(cleanId) || cleanId.toLowerCase() === "me") {
      throw new PubKitError("args.invalid", `Invalid Instagram media ID: "${mediaId}"`);
    }
    const { data } = await this.requestGraph<{ success?: boolean }>(
      "DELETE",
      `/${encodeURIComponent(cleanId)}`,
      undefined,
      signal,
    );
    return { id: cleanId, deleted: data?.success ?? true };
  }

  private async postFirstComment(mediaId: string, message: string, signal?: AbortSignal): Promise<{ id: string }> {
    const { data } = await this.requestGraph<{ id?: string }>(
      "POST",
      `/${encodeURIComponent(mediaId)}/comments`,
      { message },
      signal,
    );
    if (!data?.id) throw new PubKitError("api.http", "Instagram comment creation response missing id.");
    return { id: data.id };
  }

  /**
   * Fetches post-April 21, 2025 unified `views` Insights schema (never requests retired `impressions`/`plays`).
   */
  async getInsights(
    mediaId: string,
    options: { mediaProductType?: string; signal?: AbortSignal } = {},
  ): Promise<InstagramMetrics> {
    const isStory = options.mediaProductType?.toUpperCase() === "STORY";
    const metric = isStory
      ? "views,reach,shares,total_interactions"
      : "views,reach,likes,comments,shares,saved,total_interactions";

    const { data } = await this.requestGraph<Record<string, unknown>>(
      "GET",
      `/${encodeURIComponent(mediaId)}/insights`,
      { metric },
      options.signal,
    );
    const map = parseMetaInsightsMap(data);
    return {
      views: map.get("views") ?? null,
      reach: map.get("reach") ?? null,
      likes: map.get("likes") ?? null,
      comments: map.get("comments") ?? null,
      shares: map.get("shares") ?? null,
      saved: map.get("saved") ?? null,
      totalInteractions: map.get("total_interactions") ?? null,
    };
  }

  async getAccountInsights(
    options: { since?: string; until?: string; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    const params: Record<string, string> = {
      metric: "views,reach,accounts_engaged,total_interactions",
      period: "day",
      metric_type: "total_value",
    };
    if (options.since) params["since"] = options.since;
    if (options.until) params["until"] = options.until;
    const { data } = await this.requestGraph<Record<string, unknown>>(
      "GET",
      `/${encodeURIComponent(this.igUserId)}/insights`,
      params,
      options.signal,
    );
    return data;
  }

  async getActivity(options: InstagramActivityOptions = {}): Promise<InstagramFeedResult> {
    const maxPages = options.maxPages ?? 5;
    const maxItems = options.maxItems ?? 250;
    const items: InstagramPostRecord[] = [];
    const seen = new Set<string>();
    const seenCursors = new Set<string>();
    const cursor = options.cursor?.trim() || undefined;
    let after: string | undefined = cursor;
    if (after) seenCursors.add(after);
    let pagesFetched = 0;
    let hasMore = false;
    let lastRateLimit: InstagramFeedResult["rateLimit"];

    while (pagesFetched < maxPages && items.length < maxItems) {
      const limit = Math.min(100, maxItems - items.length);
      const params: Record<string, string> = { fields: IG_MEDIA_FIELDS, limit: String(limit) };
      if (after) params["after"] = after;

      const { data, rateLimit } = await this.requestGraph<{
        data?: Array<Record<string, unknown>>;
        paging?: { cursors?: { after?: string }; next?: string };
      }>("GET", `/${encodeURIComponent(this.igUserId)}/media`, params, options.signal);

      pagesFetched += 1;
      lastRateLimit = rateLimit;

      const rows = data?.data ?? [];
      for (const row of rows) {
        const rec = normalizeIgPost(row, { mediaUrlRequested: true });
        if (!rec.id || seen.has(rec.id)) continue;
        seen.add(rec.id);
        items.push(rec);
      }

      const nextAfter = data?.paging?.cursors?.after;
      if (!nextAfter || !data?.paging?.next) {
        after = undefined;
        hasMore = false;
        break;
      }
      if (seenCursors.has(nextAfter)) {
        throw new PubKitError("api.http", "Instagram pagination cursor repeated.", {
          details: { cursor: nextAfter },
        });
      }
      seenCursors.add(nextAfter);
      after = nextAfter;
      hasMore = true;
    }

    return { items, nextCursor: after ?? null, hasMore, pagesFetched, rateLimit: lastRateLimit };
  }

  async sync(storageInput: StorageLayout, options: InstagramSyncOptions = {}): Promise<InstagramSyncResult> {
    const fullSync = options.fullSync ?? false;
    const refreshExisting = options.refreshExisting ?? false;
    const cursor = options.cursor?.trim() || undefined;

    return runArchiveSync<InstagramPostRecord>({
      platform: "instagram",
      accountId: this.igUserId,
      storageInput,
      fullSync,
      refreshExisting,
      downloadMedia: options.downloadMedia,
      now: this.now,
      signal: options.signal,
      fetchItems: async () => {
        const activity = await this.getActivity({
          cursor,
          maxPages: options.maxPages ?? (fullSync ? Number.POSITIVE_INFINITY : 5),
          maxItems: options.maxItems ?? (fullSync ? Number.POSITIVE_INFINITY : 250),
          signal: options.signal,
        });
        return {
          items: activity.items,
          pagesFetched: activity.pagesFetched,
          hasMore: activity.hasMore,
          nextCursor: activity.nextCursor,
          boundedWindow: Boolean(cursor),
        };
      },
      getId: (item) => item.id,
      getCreatedAt: (item) => item.timestamp,
      prepareItem: async ({ item, existingPost, existingMeta, layout, wantMedia }) => {
        const existingMedia = (existingMeta?.["media"] ?? existingPost?.["media"]) as
          | Record<string, unknown>[]
          | undefined;
        const itemErrors: SyncItemError[] = [];

        let media = item.media;
        let mediaDownloaded = 0;
        let mediaSkipped = 0;
        let mediaUnavailable = 0;

        // Archive media BEFORE fetching Insights so Insights errors (e.g. code 10 <5 viewers)
        // never block media archival.
        if (media && media.length > 0) {
          if (wantMedia) {
            const archived = await archiveMediaList({
              postId: item.id,
              createdAt: item.timestamp,
              items: media as unknown as Record<string, unknown>[],
              existingItems: existingMedia,
              layout,
              http: this.http,
              getDescriptor: (raw) => {
                const m = raw as unknown as InstagramMediaRecord;
                return {
                  id: m.id,
                  kind: m.kind,
                  ext: extFromMediaUrl(m.kind, m.downloadUrl ?? m.canonicalUrl),
                  downloadUrl: m.downloadUrl,
                };
              },
              stripVolatile: (raw) => {
                const { downloadUrl: _drop, ...rest } = raw;
                return rest;
              },
              signal: options.signal,
            });
            media = archived.media as unknown as InstagramMediaRecord[];
            mediaDownloaded = archived.downloaded;
            mediaSkipped = archived.skipped;
            mediaUnavailable = archived.unavailable;
            itemErrors.push(...archived.errors);
          } else {
            const stripped = media.map(({ downloadUrl: _drop, ...rest }) => rest);
            media = mergeExistingMediaList(
              stripped as unknown as Record<string, unknown>[],
              existingMedia,
            ) as unknown as InstagramMediaRecord[];
          }
        } else if (existingMedia && existingMedia.length > 0) {
          media = mergeExistingMediaList([], existingMedia) as unknown as InstagramMediaRecord[];
        }

        let metrics: InstagramMetrics | undefined =
          item.metrics ?? ((existingMeta ?? existingPost)?.["metrics"] as InstagramMetrics | undefined);
        if (options.hydrateMetrics) {
          try {
            metrics = await this.getInsights(item.id, {
              mediaProductType: item.mediaProductType,
              signal: options.signal,
            });
          } catch (err) {
            if (isFatalSyncError(err)) throw err;
            const pk = isPubKitError(err) ? err : new PubKitError("api.http", String(err));
            itemErrors.push({ id: item.id, stage: "metrics", code: pk.code, message: pk.message });
          }
        }

        const fullPost: InstagramPostRecord = {
          ...item,
          ...(metrics ? { metrics } : {}),
          ...(media ? { media } : {}),
        };

        if (layout.metadataDir) {
          const { metrics: mStats, media: md, likeCount, commentsCount, ...corePost } = fullPost;
          return {
            postObject: corePost as Record<string, unknown>,
            metaObject: {
              id: fullPost.id,
              ...(likeCount !== undefined ? { likeCount } : {}),
              ...(commentsCount !== undefined ? { commentsCount } : {}),
              ...(mStats ? { metrics: mStats } : {}),
              ...(md ? { media: md } : {}),
            },
            mediaDownloaded,
            mediaSkipped,
            mediaUnavailable,
            itemErrors,
          };
        }

        return {
          postObject: fullPost as unknown as Record<string, unknown>,
          mediaDownloaded,
          mediaSkipped,
          mediaUnavailable,
          itemErrors,
        };
      },
    });
  }

  async refreshMetrics(
    storageInput: StorageLayout,
    options: InstagramRefreshMetricsOptions = {},
  ): Promise<InstagramRefreshMetricsResult> {
    const layout = resolveStorageLayout(storageInput);
    const existingState = await readSyncState(layout.stateFile, {
      platform: "instagram",
      accountId: this.igUserId,
    });
    const rawIds = options.ids && options.ids.length > 0 ? options.ids : (existingState?.knownIds ?? []);
    const ids = filterRecentIdsBeforeFetch(
      rawIds,
      options.recentDays,
      this.now(),
      existingState?.knownTimestamps,
    );
    if (ids.length === 0) {
      return { checked: 0, updated: 0, unchanged: 0, failedIds: [] };
    }

    const cutoffMs = options.recentDays !== undefined ? this.now() - options.recentDays * 24 * 60 * 60 * 1000 : null;
    let checked = 0;
    let updated = 0;
    let unchanged = 0;
    const failedIds: string[] = [];

    for (const id of ids) {
      throwIfAborted(options.signal);
      let ts: string | null = existingState?.knownTimestamps?.[id] ?? null;
      let likeCount: number | undefined;
      let commentsCount: number | undefined;
      let metrics: InstagramMetrics;

      try {
        const { data: postRaw } = await this.requestGraph<Record<string, unknown>>(
          "GET",
          `/${encodeURIComponent(id)}`,
          { fields: "id,timestamp,media_product_type,like_count,comments_count" },
          options.signal,
        );
        ts = normalizeUtcTimestamp(postRaw["timestamp"]) ?? ts;
        if (cutoffMs !== null && ts && Date.parse(ts) < cutoffMs) continue;
        if (typeof postRaw["like_count"] === "number") likeCount = postRaw["like_count"];
        if (typeof postRaw["comments_count"] === "number") commentsCount = postRaw["comments_count"];

        metrics = await this.getInsights(id, {
          mediaProductType: typeof postRaw["media_product_type"] === "string" ? postRaw["media_product_type"] : undefined,
          signal: options.signal,
        });
      } catch (err) {
        // Record per-item notFound and unavailable Insights (low-view Story / pre-business post) in failedIds;
        // propagate auth/rate-limit/cancel/disk/5xx errors.
        const isInsightsUnavailable =
          isPubKitError(err) &&
          err.code === "api.http" &&
          Boolean((err.details as Record<string, unknown> | undefined)?.["insightsUnavailable"]);
        if (isPubKitError(err) && (err.code === "api.notFound" || isInsightsUnavailable)) {
          failedIds.push(id);
          continue;
        }
        throw err;
      }

      checked += 1;
      const patch = {
        ...(likeCount !== undefined ? { likeCount } : {}),
        ...(commentsCount !== undefined ? { commentsCount } : {}),
        metrics,
      };
      const wrote = await persistRefreshedMetrics({
        layout,
        id,
        createdAt: ts,
        metaPatch: { id, ...patch },
        inlinePatch: patch,
        fallbackInlineBase: { id, timestamp: ts },
      });
      if (wrote) updated += 1;
      else unchanged += 1;
    }

    return { checked, updated, unchanged, failedIds };
  }

  async discoverProfile(username: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const clean = username.trim().replace(/^@/, "");
    if (!/^[A-Za-z0-9._]{1,30}$/.test(clean)) {
      throw new PubKitError("args.invalid", `Invalid Instagram username: "${username}"`);
    }
    const { data } = await this.requestGraph<Record<string, unknown>>(
      "GET",
      `/${encodeURIComponent(this.igUserId)}`,
      {
        fields: `business_discovery.username(${clean}){id,username,name,biography,followers_count,follows_count,media_count,media.limit(10){id,caption,media_type,permalink,timestamp,like_count,comments_count}}`,
      },
      signal,
    );
    return (data["business_discovery"] as Record<string, unknown>) ?? data;
  }

  async hashtagSearch(
    tag: string,
    mode: "top" | "recent" = "top",
    signal?: AbortSignal,
  ): Promise<{ hashtagId: string; items: InstagramPostRecord[] }> {
    const clean = tag.replace(/^#/, "").trim();
    if (!clean) throw new PubKitError("args.invalid", "Hashtag cannot be empty.");

    const { data: searchData } = await this.requestGraph<{ data?: Array<{ id?: string }> }>(
      "GET",
      "/ig_hashtag_search",
      { user_id: this.igUserId, q: clean },
      signal,
    );
    const hashtagId = searchData?.data?.[0]?.id;
    if (!hashtagId) {
      throw new PubKitError("api.notFound", `No Instagram hashtag found for "${clean}".`);
    }

    const edge = mode === "recent" ? "recent_media" : "top_media";
    const { data: mediaData } = await this.requestGraph<{ data?: Array<Record<string, unknown>> }>(
      "GET",
      `/${encodeURIComponent(hashtagId)}/${edge}`,
      {
        user_id: this.igUserId,
        fields: "id,caption,media_type,permalink,timestamp,like_count,comments_count",
      },
      signal,
    );

    return {
      hashtagId,
      items: (mediaData?.data ?? []).map((row) => normalizeIgPost(row, { mediaUrlRequested: false })),
    };
  }
}

export function createInstagramClient(options: InstagramClientOptions): InstagramClient {
  return new InstagramClient(options);
}
