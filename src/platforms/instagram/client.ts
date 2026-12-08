/**
 * Meta Instagram Graph API client supporting explicit `authMode` split:
 * - `instagram-login` -> `https://graph.instagram.com/<version>` (60-day refreshable token, no FB Page)
 * - `facebook-login`  -> `https://graph.facebook.com/<version>` + `https://rupload.facebook.com/ig-api-upload/<version>`
 *   (unlocks streaming resumable binary video upload, `DELETE /{id}`, and `ig_hashtag_search`).
 *
 * Uses post-April 21, 2025 unified `views` Insights schema only (never retired `impressions`/`plays`).
 */

import { createReadStream } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import {
  HttpTransport,
  PubKitError,
  SESSION_FORMAT,
  SYNC_STATE_FORMAT,
  SessionStore,
  collectCredentialSecrets,
  normalizeUtcTimestamp,
  orderOldestFirst,
  readSyncState,
  resolveMediaFilePath,
  resolveMetadataFilePath,
  resolvePostFilePath,
  resolveStorageLayout,
  stripVolatileUrlQuery,
  throwIfAborted,
  updateUtcWatermark,
  writeCanonicalJsonIfChanged,
  writeSyncState,
  type StorageLayout,
  type StoredSessionRecord,
  type SyncState,
  type ValidationResult,
} from "../../core/index.ts";
import type {
  InstagramActivityOptions,
  InstagramClientOptions,
  InstagramCommentRecord,
  InstagramFeedResult,
  InstagramMediaRecord,
  InstagramMetrics,
  InstagramPostInput,
  InstagramPostRecord,
  InstagramQuotaSnapshot,
  InstagramRefreshMetricsOptions,
  InstagramRefreshMetricsResult,
  InstagramSyncOptions,
  InstagramSyncResult,
} from "./types.ts";
import { validateInstagramPost } from "./validate.ts";

const DEFAULT_API_VERSION = "v25.0";
const MIN_REFRESH_AGE_MS = 24 * 60 * 60 * 1000;
const REFRESH_BEFORE_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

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

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  throwIfAborted(signal);
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new PubKitError("cancelled", "Operation cancelled during wait.", { cause: signal?.reason }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function classifyInstagramError(
  status: number,
  data: unknown,
  rateLimit?: InstagramFeedResult["rateLimit"],
): PubKitError {
  const errObj =
    data && typeof data === "object" && "error" in data && typeof (data as Record<string, unknown>)["error"] === "object"
      ? ((data as Record<string, unknown>)["error"] as Record<string, unknown>)
      : undefined;
  const msg = typeof errObj?.["message"] === "string" ? errObj["message"] : `HTTP ${status}`;
  const code = typeof errObj?.["code"] === "number" ? errObj["code"] : undefined;
  const subcode = typeof errObj?.["error_subcode"] === "number" ? errObj["error_subcode"] : undefined;

  if (subcode === 2207085) {
    return new PubKitError(
      "api.tierRestricted",
      `Instagram media deletion rejected (subcode 2207085 — account or media type ineligible for DELETE): ${msg}`,
      { httpStatus: status, rateLimit, details: { code, subcode } },
    );
  }
  if (status === 401 || code === 190) {
    return new PubKitError("auth.failed", `Instagram auth failed (${status}, code ${code ?? "?"}): ${msg}`, {
      httpStatus: status,
      rateLimit,
      details: { code, subcode },
    });
  }
  if (status === 403 || code === 10 || code === 200) {
    return new PubKitError(
      "auth.scopeMissing",
      `Instagram permission/scope error (${status}, code ${code ?? "?"}): ${msg}`,
      { httpStatus: status, rateLimit, details: { code, subcode } },
    );
  }
  if (status === 429 || code === 4 || code === 17 || code === 32 || code === 613) {
    return new PubKitError("api.rateLimited", `Instagram rate limit reached (${status}, code ${code ?? "?"}): ${msg}`, {
      httpStatus: status,
      rateLimit,
      details: { code, subcode },
    });
  }
  if (status === 404) {
    return new PubKitError("api.notFound", `Instagram resource not found (404): ${msg}`, {
      httpStatus: status,
      rateLimit,
      details: { code, subcode },
    });
  }
  return new PubKitError("api.http", `Instagram API error (${status}, code ${code ?? "?"}): ${msg}`, {
    httpStatus: status,
    rateLimit,
    details: { code, subcode },
  });
}

function extFromUrl(kind: "image" | "video", url?: string): string {
  if (url) {
    try {
      const ext = path.extname(new URL(url).pathname).toLowerCase().replace(/^\./, "");
      if (["jpg", "jpeg", "png", "webp", "mp4", "mov"].includes(ext)) {
        return ext === "jpeg" ? "jpg" : ext;
      }
    } catch {
      // ignore
    }
  }
  return kind === "video" ? "mp4" : "jpg";
}

function normalizeIgMedia(raw: Record<string, unknown>): InstagramMediaRecord[] {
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
          : { mediaUnavailableReason: "licensed_audio_or_restricted" }),
      });
    }
    return out;
  }

  const id = String(raw["id"] ?? "");
  const mt = String(raw["media_type"] ?? "").toUpperCase();
  const kind: "image" | "video" = mt === "VIDEO" || mt === "REELS" ? "video" : "image";
  const downloadUrl = typeof raw["media_url"] === "string" ? raw["media_url"] : undefined;
  if (id) {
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

function normalizeIgPost(raw: Record<string, unknown>, isStory?: boolean): InstagramPostRecord {
  const media = normalizeIgMedia(raw);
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
    ...(isStory ? { isStory: true } : {}),
    ...(media.length > 0 ? { media } : {}),
  };
}

function stripDownloadUrls(media?: InstagramMediaRecord[]): InstagramMediaRecord[] | undefined {
  if (!media || media.length === 0) return undefined;
  return media.map(({ downloadUrl: _drop, ...rest }) => rest);
}

export class InstagramClient {
  private readonly credentials: InstagramClientOptions["credentials"];
  private readonly apiVersion: string;
  private readonly graphBaseUrl: string;
  private readonly ruploadBaseUrl: string;
  private readonly hashtagPolicy: NonNullable<InstagramClientOptions["hashtagPolicy"]>;
  private readonly http: HttpTransport;
  private readonly sessionStore: SessionStore;
  private readonly logger?: InstagramClientOptions["logger"];
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(options: InstagramClientOptions) {
    this.credentials = options.credentials;
    this.apiVersion = options.apiVersion ?? DEFAULT_API_VERSION;
    const defaultHost =
      options.credentials.authMode === "instagram-login"
        ? `https://graph.instagram.com/${this.apiVersion}`
        : `https://graph.facebook.com/${this.apiVersion}`;
    this.graphBaseUrl = (options.graphBaseUrl ?? defaultHost).replace(/\/+$/, "");
    this.ruploadBaseUrl = (
      options.ruploadBaseUrl ?? `https://rupload.facebook.com/ig-api-upload/${this.apiVersion}`
    ).replace(/\/+$/, "");
    this.hashtagPolicy = options.hashtagPolicy ?? "warn-5";
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.http = new HttpTransport({
      fetch: options.fetch,
      defaultTimeoutMs: options.timeoutMs,
      logger: options.logger,
      secrets: collectCredentialSecrets(options.credentials),
      now: this.now,
    });
    this.sessionStore = options.sessionStore ?? new SessionStore({ platform: "instagram", now: this.now });
  }

  close(): void {
    // Pooled HTTP connections managed by Node's fetch dispatcher.
  }

  get authMode() {
    return this.credentials.authMode;
  }

  get igUserId(): string {
    return this.credentials.account.igUserId;
  }

  private assertFacebookLogin(capability: string): void {
    if (this.credentials.authMode !== "facebook-login") {
      throw new PubKitError(
        "auth.scopeMissing",
        `Instagram ${capability} requires authMode "facebook-login" (current authMode is "${this.credentials.authMode}").`,
      );
    }
  }

  validatePost(input: InstagramPostInput, options?: { checkFiles?: boolean }): ValidationResult {
    return validateInstagramPost(input, {
      authMode: this.credentials.authMode,
      hashtagPolicy: this.hashtagPolicy,
      checkFiles: options?.checkFiles,
    });
  }

  private needsInstagramLoginRefresh(session: StoredSessionRecord | null): boolean {
    if (this.credentials.authMode !== "instagram-login") return false;
    if (!session?.accessToken) return false;
    const nowMs = this.now();
    const expMs = session.expiresAt ? Date.parse(session.expiresAt) : NaN;
    const issuedMs = session.issuedAt ? Date.parse(session.issuedAt) : NaN;
    if (!Number.isFinite(expMs) || nowMs >= expMs) return false;
    if (Number.isFinite(issuedMs) && nowMs - issuedMs < MIN_REFRESH_AGE_MS) return false;
    return expMs - nowMs <= REFRESH_BEFORE_EXPIRY_MS;
  }

  private async getAccessToken(signal?: AbortSignal): Promise<string> {
    const existing = await this.sessionStore.load();
    const baseSession: StoredSessionRecord = existing ?? {
      format: SESSION_FORMAT,
      platform: "instagram",
      accountId: this.igUserId,
      accessToken: this.credentials.auth.accessToken,
      issuedAt: this.credentials.auth.issuedAt ?? new Date(this.now()).toISOString(),
      ...(this.credentials.auth.expiresAt ? { expiresAt: this.credentials.auth.expiresAt } : {}),
    };

    if (!this.needsInstagramLoginRefresh(baseSession)) {
      return baseSession.accessToken;
    }

    const refreshed = await this.sessionStore.ensureSession(
      (s) => Boolean(s?.accessToken) && !this.needsInstagramLoginRefresh(s),
      async (current) => {
        const tokenToRefresh = current?.accessToken ?? baseSession.accessToken;
        return this.refreshInstagramLoginToken(tokenToRefresh, signal);
      },
      signal,
    );
    return refreshed.accessToken;
  }

  async refreshInstagramLoginToken(currentToken?: string, signal?: AbortSignal): Promise<StoredSessionRecord> {
    if (this.credentials.authMode !== "instagram-login") {
      throw new PubKitError(
        "args.invalid",
        "ig_refresh_token only applies to instagram-login tokens (facebook-login uses Page/System User tokens).",
      );
    }
    const token = currentToken ?? this.credentials.auth.accessToken;
    const params = new URLSearchParams({
      grant_type: "ig_refresh_token",
      access_token: token,
    });
    const refreshHost = this.graphBaseUrl.replace(/\/v\d+\.\d+$/, "");
    const res = await this.http.requestJson<{ access_token?: string; expires_in?: number }>(
      `${refreshHost}/refresh_access_token?${params.toString()}`,
      { method: "GET", signal },
    );
    if (res.status < 200 || res.status >= 300 || !res.data?.access_token) {
      throw classifyInstagramError(res.status, res.data, res.rateLimit);
    }
    const nowMs = this.now();
    const expiresInSec = res.data.expires_in ?? 60 * 24 * 60 * 60;
    return {
      format: SESSION_FORMAT,
      platform: "instagram",
      accountId: this.igUserId,
      accessToken: res.data.access_token,
      issuedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + expiresInSec * 1000).toISOString(),
    };
  }

  private async requestGraph<T>(
    method: "GET" | "POST" | "DELETE",
    endpoint: string,
    params?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<{ data: T; rateLimit?: InstagramFeedResult["rateLimit"] }> {
    const token = await this.getAccessToken(signal);
    const cleanPath = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };
    let url = `${this.graphBaseUrl}${cleanPath}`;
    let body: string | undefined;

    if (params && Object.keys(params).length > 0) {
      const sp = new URLSearchParams(params);
      if (method === "GET" || method === "DELETE") {
        url += (url.includes("?") ? "&" : "?") + sp.toString();
      } else {
        headers["Content-Type"] = "application/x-www-form-urlencoded";
        body = sp.toString();
      }
    }

    const res = await this.http.requestJson<T>(url, { method, headers, body, signal });
    if (res.status < 200 || res.status >= 300) {
      throw classifyInstagramError(res.status, res.data, res.rateLimit);
    }
    return { data: res.data, rateLimit: res.rateLimit };
  }

  private async uploadResumableVideo(
    containerId: string,
    filePath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    this.assertFacebookLogin("direct resumable video upload");
    const token = await this.getAccessToken(signal);
    const info = await stat(filePath);
    const bodyStream = Readable.toWeb(createReadStream(filePath)) as ReadableStream;

    const res = await this.http.requestJson<{ success?: boolean; h?: string }>(
      `${this.ruploadBaseUrl}/${encodeURIComponent(containerId)}`,
      {
        method: "POST",
        headers: {
          Authorization: `OAuth ${token}`,
          offset: "0",
          file_size: String(info.size),
          "Content-Type": "application/octet-stream",
        },
        body: bodyStream,
        timeoutMs: 180_000,
        signal,
      },
    );
    if (res.status < 200 || res.status >= 300 || res.data?.success === false) {
      throw classifyInstagramError(res.status, res.data, res.rateLimit);
    }
  }

  private async pollContainer(containerId: string, signal?: AbortSignal): Promise<void> {
    for (let attempt = 0; attempt < 90; attempt += 1) {
      const { data } = await this.requestGraph<Record<string, unknown>>(
        "GET",
        `/${encodeURIComponent(containerId)}`,
        { fields: "id,status_code,status" },
        signal,
      );
      const code = String(data["status_code"] ?? "").toUpperCase();
      if (code === "FINISHED" || code === "PUBLISHED") return;
      if (code === "ERROR" || code === "EXPIRED") {
        throw new PubKitError(
          "media.processingFailed",
          `Instagram media container ${containerId} failed (${code}): ${String(data["status"] ?? "unknown")}`,
        );
      }
      await this.sleep(2_000, signal);
    }
    throw new PubKitError("api.timeout", `Timed out waiting for Instagram container ${containerId}.`);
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
            // Strictly lowercase `resumable` per Meta rupload contract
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
          await this.uploadResumableVideo(child.id, item.videoPath, signal);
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
      if (caption.length > 0 && input.kind !== "story") params["caption"] = caption;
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
      } else if (input.kind === "story") {
        params["media_type"] = "STORIES";
        if (input.imageUrl) {
          params["image_url"] = input.imageUrl;
        } else if (input.videoPath) {
          params["upload_type"] = "resumable";
        } else {
          params["video_url"] = input.videoUrl!;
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
        await this.uploadResumableVideo(containerId, input.videoPath, signal);
      }
    }

    await this.pollContainer(containerId, signal);

    const { data: pub } = await this.requestGraph<{ id?: string }>(
      "POST",
      `/${encodeURIComponent(this.igUserId)}/media_publish`,
      { creation_id: containerId },
      signal,
    );
    if (!pub?.id) throw new PubKitError("api.http", "Instagram media_publish response missing id.");

    let firstCommentId: string | undefined;
    if (input.firstComment?.trim()) {
      const delay = input.firstCommentDelayMs ?? 2_000;
      if (delay > 0) await this.sleep(delay, signal);
      const comment = await this.comment(pub.id, input.firstComment.trim(), signal);
      firstCommentId = comment.id;
    }

    this.logger?.info("instagram.post.created", "Published Instagram media", { id: pub.id, kind: input.kind });
    return {
      id: pub.id,
      mediaType: input.kind.toUpperCase(),
      caption,
      timestamp: new Date(this.now()).toISOString(),
      ...(input.kind === "story" ? { isStory: true } : {}),
      ...(firstCommentId ? { firstCommentId } : {}),
    };
  }

  async delete(mediaId: string, signal?: AbortSignal): Promise<{ id: string; deleted: boolean }> {
    this.assertFacebookLogin("media deletion (DELETE /{ig-media-id})");
    const { data } = await this.requestGraph<{ success?: boolean }>(
      "DELETE",
      `/${encodeURIComponent(mediaId)}`,
      undefined,
      signal,
    );
    return { id: mediaId, deleted: data?.success ?? true };
  }

  async comment(mediaId: string, message: string, signal?: AbortSignal): Promise<{ id: string }> {
    const clean = message.trim();
    if (!clean) throw new PubKitError("args.invalid", "Comment message cannot be empty.");
    const { data } = await this.requestGraph<{ id?: string }>(
      "POST",
      `/${encodeURIComponent(mediaId)}/comments`,
      { message: clean },
      signal,
    );
    if (!data?.id) throw new PubKitError("api.http", "Instagram comment creation response missing id.");
    return { id: data.id };
  }

  async getComments(
    mediaId: string,
    options: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<InstagramCommentRecord[]> {
    const { data } = await this.requestGraph<{ data?: Array<Record<string, unknown>> }>(
      "GET",
      `/${encodeURIComponent(mediaId)}/comments`,
      {
        fields: "id,text,username,timestamp,hidden,like_count",
        limit: String(options.limit ?? 50),
      },
      options.signal,
    );
    return (data?.data ?? []).map((c) => ({
      id: String(c["id"] ?? ""),
      text: String(c["text"] ?? ""),
      ...(typeof c["username"] === "string" ? { username: c["username"] } : {}),
      timestamp: normalizeUtcTimestamp(c["timestamp"]),
      ...(typeof c["hidden"] === "boolean" ? { hidden: c["hidden"] } : {}),
      ...(typeof c["like_count"] === "number" ? { likeCount: c["like_count"] } : {}),
    }));
  }

  async replyToComment(commentId: string, message: string, signal?: AbortSignal): Promise<{ id: string }> {
    const { data } = await this.requestGraph<{ id?: string }>(
      "POST",
      `/${encodeURIComponent(commentId)}/replies`,
      { message: message.trim() },
      signal,
    );
    if (!data?.id) throw new PubKitError("api.http", "Instagram replyToComment response missing id.");
    return { id: data.id };
  }

  async hideComment(commentId: string, hide: boolean, signal?: AbortSignal): Promise<{ id: string; hidden: boolean }> {
    await this.requestGraph("POST", `/${encodeURIComponent(commentId)}`, { hide: String(hide) }, signal);
    return { id: commentId, hidden: hide };
  }

  async deleteComment(commentId: string, signal?: AbortSignal): Promise<{ id: string; deleted: boolean }> {
    const { data } = await this.requestGraph<{ success?: boolean }>(
      "DELETE",
      `/${encodeURIComponent(commentId)}`,
      undefined,
      signal,
    );
    return { id: commentId, deleted: data?.success ?? true };
  }

  async getQuota(signal?: AbortSignal): Promise<InstagramQuotaSnapshot> {
    const { data, rateLimit } = await this.requestGraph<{ data?: Array<Record<string, unknown>> }>(
      "GET",
      `/${encodeURIComponent(this.igUserId)}/content_publishing_limit`,
      { fields: "config,quota_usage" },
      signal,
    );
    const row = data?.data?.[0] ?? {};
    const cfg = row["config"] as Record<string, unknown> | undefined;
    return {
      quotaUsage: typeof row["quota_usage"] === "number" ? row["quota_usage"] : undefined,
      quotaTotal: typeof cfg?.["quota_total"] === "number" ? cfg["quota_total"] : undefined,
      quotaDuration: typeof cfg?.["quota_duration"] === "number" ? cfg["quota_duration"] : undefined,
      rateLimit,
    };
  }

  /**
   * Fetches post-April 21, 2025 unified `views` Insights schema (never requests retired `impressions` or `plays`).
   */
  async getInsights(mediaId: string, signal?: AbortSignal): Promise<InstagramMetrics> {
    const { data } = await this.requestGraph<{
      data?: Array<{ name?: string; values?: Array<{ value?: number }>; total_value?: { value?: number } }>;
    }>(
      "GET",
      `/${encodeURIComponent(mediaId)}/insights`,
      { metric: "views,reach,likes,comments,shares,saved,total_interactions" },
      signal,
    );

    const map = new Map<string, number>();
    for (const row of data?.data ?? []) {
      if (!row.name) continue;
      const val = row.total_value?.value ?? row.values?.[0]?.value;
      if (typeof val === "number") map.set(row.name, val);
    }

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
    options: { period?: "day" | "week" | "days_28"; since?: string; until?: string; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    const params: Record<string, string> = {
      metric: "views,reach,accounts_engaged,total_interactions",
      period: options.period ?? "day",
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
    let after: string | undefined;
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
        const rec = normalizeIgPost(row, false);
        if (!rec.id || seen.has(rec.id)) continue;
        seen.add(rec.id);
        items.push(rec);
        if (items.length >= maxItems) break;
      }

      const nextAfter = data?.paging?.cursors?.after;
      if (!nextAfter || !data?.paging?.next || rows.length === 0) {
        after = undefined;
        hasMore = false;
        break;
      }
      after = nextAfter;
      hasMore = true;
    }

    if (options.includeStories) {
      const { data, rateLimit } = await this.requestGraph<{ data?: Array<Record<string, unknown>> }>(
        "GET",
        `/${encodeURIComponent(this.igUserId)}/stories`,
        { fields: IG_MEDIA_FIELDS },
        options.signal,
      );
      pagesFetched += 1;
      lastRateLimit = rateLimit ?? lastRateLimit;
      for (const row of data?.data ?? []) {
        const rec = normalizeIgPost(row, true);
        if (!rec.id || seen.has(rec.id)) continue;
        seen.add(rec.id);
        items.push(rec);
      }
    }

    return { items, nextCursor: after ?? null, hasMore, pagesFetched, rateLimit: lastRateLimit };
  }

  async sync(storageInput: StorageLayout, options: InstagramSyncOptions = {}): Promise<InstagramSyncResult> {
    const layout = resolveStorageLayout(storageInput);
    const existingState = await readSyncState(layout.stateFile, "instagram");
    const knownIds = new Set<string>(existingState?.knownIds ?? []);
    let watermark = {
      newestId: existingState?.newestId ?? null,
      newestCreatedAt: existingState?.newestCreatedAt ?? null,
    };

    const fullSync = options.fullSync ?? false;
    const refreshExisting = options.refreshExisting ?? false;

    const activity = await this.getActivity({
      includeStories: options.includeStories ?? false,
      maxPages: options.maxPages ?? 5,
      maxItems: options.maxItems ?? 250,
      signal: options.signal,
    });

    const targets: InstagramPostRecord[] = [];
    let skippedKnown = 0;
    for (const item of activity.items) {
      if (!fullSync && !refreshExisting && knownIds.has(item.id)) {
        skippedKnown += 1;
        continue;
      }
      targets.push(item);
    }

    const ordered = orderOldestFirst(targets.map((t) => ({ ...t, createdAt: t.timestamp })));
    const wantMedia = options.downloadMedia ?? Boolean(layout.mediaDir || layout.imagesDir || layout.videosDir);
    let written = 0;
    let unchanged = 0;
    let mediaDownloaded = 0;
    let mediaSkipped = 0;
    let mediaUnavailable = 0;

    const persistState = async (updateSyncAt: boolean): Promise<SyncState> => {
      const next: SyncState = {
        format: SYNC_STATE_FORMAT,
        platform: "instagram",
        accountId: this.igUserId,
        newestId: watermark.newestId,
        newestCreatedAt: watermark.newestCreatedAt,
        lastSyncAt: updateSyncAt ? new Date(this.now()).toISOString() : (existingState?.lastSyncAt ?? null),
        knownIds: [...knownIds],
      };
      await writeSyncState(layout.stateFile, next);
      return next;
    };

    try {
      for (const wrapped of ordered) {
        throwIfAborted(options.signal);
        const { createdAt: _createdAt, ...post } = wrapped;
        const postToSave: InstagramPostRecord = { ...post };

        if (options.hydrateMetrics) {
          postToSave.metrics = await this.getInsights(postToSave.id, options.signal);
        }

        if (wantMedia && postToSave.media && postToSave.media.length > 0) {
          const updatedMedia: InstagramMediaRecord[] = [];
          for (const m of postToSave.media) {
            if (!m.downloadUrl) {
              mediaUnavailable += 1;
              updatedMedia.push(m);
              continue;
            }
            const destPath = resolveMediaFilePath(layout, {
              postId: postToSave.id,
              mediaId: m.id,
              kind: m.kind,
              ext: extFromUrl(m.kind, m.downloadUrl),
              createdAt: postToSave.timestamp,
            });
            if (!destPath) {
              updatedMedia.push(m);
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
              mediaSkipped += 1;
              updatedMedia.push({ ...m, localPath: path.relative(layout.postsDir, destPath) });
            } else {
              const dl = await this.http.downloadBinaryAtomic(m.downloadUrl, destPath, { signal: options.signal });
              mediaDownloaded += 1;
              updatedMedia.push({
                ...m,
                localPath: path.relative(layout.postsDir, destPath),
                sha256: dl.sha256,
                bytes: dl.bytes,
              });
            }
          }
          postToSave.media = updatedMedia;
        }

        // Strip volatile signed download URLs before saving Canonical JSON
        postToSave.media = stripDownloadUrls(postToSave.media);

        const postPath = resolvePostFilePath(layout, { id: postToSave.id, createdAt: postToSave.timestamp });
        const metaPath = resolveMetadataFilePath(layout, { id: postToSave.id, createdAt: postToSave.timestamp });

        if (metaPath) {
          const { metrics, media, likeCount, commentsCount, ...corePost } = postToSave;
          const pRes = await writeCanonicalJsonIfChanged(postPath, corePost);
          const mRes = await writeCanonicalJsonIfChanged(metaPath, {
            id: postToSave.id,
            ...(likeCount !== undefined ? { likeCount } : {}),
            ...(commentsCount !== undefined ? { commentsCount } : {}),
            ...(metrics ? { metrics } : {}),
            ...(media ? { media } : {}),
          });
          if (pRes.written || mRes.written) written += 1;
          else unchanged += 1;
        } else {
          const res = await writeCanonicalJsonIfChanged(postPath, postToSave);
          if (res.written) written += 1;
          else unchanged += 1;
        }

        knownIds.add(postToSave.id);
        watermark = updateUtcWatermark(watermark, { id: postToSave.id, createdAt: postToSave.timestamp });
      }

      const finalState = await persistState(true);
      return {
        postsDir: layout.postsDir,
        stateFile: layout.stateFile,
        pagesFetched: activity.pagesFetched,
        discovered: activity.items.length,
        written,
        unchanged,
        skippedKnown,
        mediaDownloaded,
        mediaSkipped,
        mediaUnavailable,
        state: finalState,
      };
    } catch (err) {
      if (written > 0 || unchanged > 0) {
        await persistState(false).catch(() => {});
      }
      throw err;
    }
  }

  async refreshMetrics(
    storageInput: StorageLayout,
    options: InstagramRefreshMetricsOptions = {},
  ): Promise<InstagramRefreshMetricsResult> {
    const layout = resolveStorageLayout(storageInput);
    const existingState = await readSyncState(layout.stateFile, "instagram");
    const ids = options.ids && options.ids.length > 0 ? options.ids : (existingState?.knownIds ?? []);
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
      try {
        const { data: postRaw } = await this.requestGraph<Record<string, unknown>>(
          "GET",
          `/${encodeURIComponent(id)}`,
          { fields: "id,timestamp,like_count,comments_count" },
          options.signal,
        );
        const ts = normalizeUtcTimestamp(postRaw["timestamp"]);
        if (cutoffMs !== null && ts && Date.parse(ts) < cutoffMs) continue;

        const metrics = await this.getInsights(id, options.signal);
        checked += 1;

        const postPath = resolvePostFilePath(layout, { id, createdAt: ts });
        const metaPath = resolveMetadataFilePath(layout, { id, createdAt: ts });

        if (metaPath) {
          let prevMeta: Record<string, unknown> = {};
          try {
            prevMeta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
          } catch {
            // new meta file
          }
          const res = await writeCanonicalJsonIfChanged(metaPath, {
            ...prevMeta,
            id,
            ...(typeof postRaw["like_count"] === "number" ? { likeCount: postRaw["like_count"] } : {}),
            ...(typeof postRaw["comments_count"] === "number" ? { commentsCount: postRaw["comments_count"] } : {}),
            metrics,
          });
          if (res.written) updated += 1;
          else unchanged += 1;
        } else {
          let prevPost: Record<string, unknown> = {};
          try {
            prevPost = JSON.parse(await readFile(postPath, "utf8")) as Record<string, unknown>;
          } catch {
            prevPost = { id, timestamp: ts };
          }
          const res = await writeCanonicalJsonIfChanged(postPath, { ...prevPost, metrics });
          if (res.written) updated += 1;
          else unchanged += 1;
        }
      } catch {
        failedIds.push(id);
      }
    }

    return { checked, updated, unchanged, failedIds };
  }

  async discoverProfile(username: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const clean = username.replace(/^@/, "").trim();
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
    this.assertFacebookLogin("hashtag search (ig_hashtag_search, 30 unique/7d)");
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
      items: (mediaData?.data ?? []).map((row) => normalizeIgPost(row, false)),
    };
  }
}

export function createInstagramClient(options: InstagramClientOptions): InstagramClient {
  return new InstagramClient(options);
}
