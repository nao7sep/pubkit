/**
 * Meta Threads API client (`graph.threads.net/v1.0`):
 * proactive >=24h/<60d token refresh, auto_publish_text shortcut, 2-step container + status poll
 * (including Meta's literal `INVALID_ASPEC_RATIO` error), carousels (`is_made_with_ai` parent-only),
 * pre-validated serial threads with partial receipts, disjoint threads+replies+ghost_posts activity
 * & Git-friendly sync with expiring signed-URL media archival, and insights (`saves: null`).
 */

import { access, readFile } from "node:fs/promises";
import path from "node:path";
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
  type ThreadReceipt,
  type ValidationResult,
} from "../../core/index.ts";
import type {
  ThreadsActivityOptions,
  ThreadsClientOptions,
  ThreadsFeedResult,
  ThreadsMediaRecord,
  ThreadsMetrics,
  ThreadsPostInput,
  ThreadsPostRecord,
  ThreadsProfile,
  ThreadsQuotaSnapshot,
  ThreadsRefreshMetricsOptions,
  ThreadsRefreshMetricsResult,
  ThreadsSearchOptions,
  ThreadsSyncOptions,
  ThreadsSyncResult,
  ThreadsThreadOptions,
} from "./types.ts";
import { inferThreadsMediaType, validateThreadsPost } from "./validate.ts";

const DEFAULT_THREADS_BASE_URL = "https://graph.threads.net/v1.0";
const MIN_REFRESH_AGE_MS = 24 * 60 * 60 * 1000; // Meta requires >= 24h age before th_refresh_token
const REFRESH_BEFORE_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000; // Proactively refresh within 7 days of 60d expiry

const THREAD_FIELDS = [
  "id",
  "media_product_type",
  "media_type",
  "media_url",
  "permalink",
  "owner",
  "username",
  "text",
  "timestamp",
  "shortcode",
  "thumbnail_url",
  "children{id,media_type,media_url,thumbnail_url,alt_text}",
  "is_quote_post",
  "is_reply",
  "is_reply_owned_by_me",
  "root_post",
  "replied_to",
  "topic_tag",
  "alt_text",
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

function classifyThreadsError(
  status: number,
  data: unknown,
  rateLimit?: ThreadsFeedResult["rateLimit"],
): PubKitError {
  const errObj =
    data && typeof data === "object" && "error" in data && typeof (data as Record<string, unknown>)["error"] === "object"
      ? ((data as Record<string, unknown>)["error"] as Record<string, unknown>)
      : undefined;
  const msg = typeof errObj?.["message"] === "string" ? errObj["message"] : `HTTP ${status}`;
  const code = typeof errObj?.["code"] === "number" ? errObj["code"] : undefined;
  const subcode = typeof errObj?.["error_subcode"] === "number" ? errObj["error_subcode"] : undefined;

  if (status === 401 || code === 190) {
    return new PubKitError("auth.failed", `Threads auth failed (${status}, code ${code ?? "?"}): ${msg}`, {
      httpStatus: status,
      rateLimit,
      details: { code, subcode },
    });
  }
  if (status === 403 || code === 10 || code === 200) {
    return new PubKitError("auth.scopeMissing", `Threads permission/scope error (${status}, code ${code ?? "?"}): ${msg}`, {
      httpStatus: status,
      rateLimit,
      details: { code, subcode },
    });
  }
  if (status === 429 || code === 4 || code === 17 || code === 32 || code === 613) {
    return new PubKitError("api.rateLimited", `Threads rate limit reached (${status}, code ${code ?? "?"}): ${msg}`, {
      httpStatus: status,
      rateLimit,
      details: { code, subcode },
    });
  }
  if (status === 404 || code === 100) {
    return new PubKitError("api.notFound", `Threads resource or parameter invalid (${status}, code ${code ?? "?"}): ${msg}`, {
      httpStatus: status,
      rateLimit,
      details: { code, subcode },
    });
  }
  return new PubKitError("api.http", `Threads API error (${status}, code ${code ?? "?"}): ${msg}`, {
    httpStatus: status,
    rateLimit,
    details: { code, subcode },
  });
}

function classifyContainerStatusError(errorMessage: string): PubKitError {
  const upper = errorMessage.toUpperCase();
  // Meta's Threads API literally spells this enum `INVALID_ASPEC_RATIO` (missing the "T").
  if (
    upper.includes("INVALID_ASPEC_RATIO") ||
    upper.includes("INVALID_ASPECT_RATIO") ||
    upper.includes("FAILED_DOWNLOADING_VIDEO") ||
    upper.includes("FAILED_PROCESSING_AUDIO") ||
    upper.includes("FAILED_PROCESSING_VIDEO") ||
    upper.includes("INVALID_BIT_RATE") ||
    upper.includes("INVALID_DURATION") ||
    upper.includes("INVALID_FRAME_RATE")
  ) {
    return new PubKitError("media.processingFailed", `Threads media container rejected: ${errorMessage}`, {
      details: { errorMessage },
    });
  }
  if (upper.includes("THREADS_API__LINK_LIMIT_EXCEEDED")) {
    return new PubKitError("validation.failed", `Threads link limit exceeded: ${errorMessage}`);
  }
  return new PubKitError("media.processingFailed", `Threads container processing failed: ${errorMessage}`);
}

function extFromMedia(kind: "image" | "video", url?: string): string {
  if (url) {
    try {
      const ext = path.extname(new URL(url).pathname).toLowerCase().replace(/^\./, "");
      if (["jpg", "jpeg", "png", "webp", "gif", "mp4", "mov"].includes(ext)) {
        return ext === "jpeg" ? "jpg" : ext;
      }
    } catch {
      // ignore
    }
  }
  return kind === "video" ? "mp4" : "jpg";
}

function normalizeThreadsMedia(raw: Record<string, unknown>): ThreadsMediaRecord[] {
  const out: ThreadsMediaRecord[] = [];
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
        ...(downloadUrl ? { canonicalUrl: stripVolatileUrlQuery(downloadUrl), downloadUrl } : {}),
        ...(typeof child["alt_text"] === "string" ? { altText: child["alt_text"] } : {}),
      });
    }
    return out;
  }

  const mt = String(raw["media_type"] ?? "").toUpperCase();
  const downloadUrl = typeof raw["media_url"] === "string" ? raw["media_url"] : undefined;
  if ((mt === "IMAGE" || mt === "VIDEO") && downloadUrl) {
    out.push({
      id: String(raw["id"] ?? ""),
      kind: mt === "VIDEO" ? "video" : "image",
      canonicalUrl: stripVolatileUrlQuery(downloadUrl),
      downloadUrl,
      ...(typeof raw["alt_text"] === "string" ? { altText: raw["alt_text"] } : {}),
    });
  }
  return out;
}

function normalizeThreadsPost(raw: Record<string, unknown>, isGhostPost?: boolean): ThreadsPostRecord {
  const media = normalizeThreadsMedia(raw);
  const rootPost = raw["root_post"] as { id?: string } | undefined;
  const repliedTo = raw["replied_to"] as { id?: string } | undefined;

  return {
    id: String(raw["id"] ?? ""),
    mediaType: String(raw["media_type"] ?? "TEXT_POST"),
    ...(typeof raw["media_product_type"] === "string" ? { mediaProductType: raw["media_product_type"] } : {}),
    ...(typeof raw["permalink"] === "string" ? { permalink: raw["permalink"] } : {}),
    ...(typeof raw["username"] === "string" ? { username: raw["username"] } : {}),
    ...(typeof raw["text"] === "string" ? { text: raw["text"] } : {}),
    timestamp: normalizeUtcTimestamp(raw["timestamp"]),
    ...(typeof raw["is_quote_post"] === "boolean" ? { isQuotePost: raw["is_quote_post"] } : {}),
    ...(typeof raw["is_reply"] === "boolean" ? { isReply: raw["is_reply"] } : {}),
    ...(typeof raw["is_reply_owned_by_me"] === "boolean" ? { isReplyOwnedByMe: raw["is_reply_owned_by_me"] } : {}),
    ...(isGhostPost ? { isGhostPost: true } : {}),
    ...(typeof raw["topic_tag"] === "string" ? { topicTag: raw["topic_tag"] } : {}),
    ...(typeof raw["alt_text"] === "string" ? { altText: raw["alt_text"] } : {}),
    ...(rootPost?.id ? { rootPostId: rootPost.id } : {}),
    ...(repliedTo?.id ? { repliedToId: repliedTo.id } : {}),
    ...(media.length > 0 ? { media } : {}),
  };
}

function stripDownloadUrls(media?: ThreadsMediaRecord[]): ThreadsMediaRecord[] | undefined {
  if (!media || media.length === 0) return undefined;
  return media.map(({ downloadUrl: _drop, ...rest }) => rest);
}

export class ThreadsClient {
  private readonly credentials: ThreadsClientOptions["credentials"];
  private readonly baseUrl: string;
  private readonly http: HttpTransport;
  private readonly sessionStore: SessionStore;
  private readonly logger?: ThreadsClientOptions["logger"];
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private cachedUserId: string | null;

  constructor(options: ThreadsClientOptions) {
    this.credentials = options.credentials;
    this.baseUrl = (options.baseUrl ?? DEFAULT_THREADS_BASE_URL).replace(/\/+$/, "");
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.cachedUserId = options.credentials.account?.userId ?? null;
    this.http = new HttpTransport({
      fetch: options.fetch,
      defaultTimeoutMs: options.timeoutMs,
      logger: options.logger,
      secrets: collectCredentialSecrets(options.credentials),
      now: this.now,
    });
    this.sessionStore = options.sessionStore ?? new SessionStore({ platform: "threads", now: this.now });
  }

  close(): void {
    // Pooled HTTP connections managed by Node's fetch dispatcher.
  }

  validatePost(input: ThreadsPostInput): ValidationResult {
    return validateThreadsPost(input);
  }

  validateThread(items: readonly ThreadsPostInput[]): { valid: boolean; results: ValidationResult[] } {
    if (items.length === 0) {
      throw new PubKitError("args.invalid", "Thread requires at least one post item.");
    }
    const results = items.map((item) => validateThreadsPost(item));
    return { valid: results.every((r) => r.valid), results };
  }

  private needsProactiveRefresh(session: StoredSessionRecord | null): boolean {
    if (!session?.accessToken) return true;
    const nowMs = this.now();
    const expMs = session.expiresAt ? Date.parse(session.expiresAt) : NaN;
    const issuedMs = session.issuedAt ? Date.parse(session.issuedAt) : NaN;
    if (!Number.isFinite(expMs)) return false;
    if (nowMs >= expMs) return false; // Already expired; Meta th_refresh_token cannot refresh expired tokens
    if (Number.isFinite(issuedMs) && nowMs - issuedMs < MIN_REFRESH_AGE_MS) {
      return false; // Meta rejects refresh if token is < 24h old
    }
    return expMs - nowMs <= REFRESH_BEFORE_EXPIRY_MS;
  }

  private async getAccessToken(signal?: AbortSignal): Promise<string> {
    const existing = await this.sessionStore.load();
    const baseSession: StoredSessionRecord = existing ?? {
      format: SESSION_FORMAT,
      platform: "threads",
      accountId: this.cachedUserId ?? this.credentials.account?.username ?? "me",
      accessToken: this.credentials.auth.accessToken,
      issuedAt: this.credentials.auth.issuedAt ?? new Date(this.now()).toISOString(),
      ...(this.credentials.auth.expiresAt ? { expiresAt: this.credentials.auth.expiresAt } : {}),
    };

    if (!this.needsProactiveRefresh(baseSession)) {
      return baseSession.accessToken;
    }

    const refreshed = await this.sessionStore.ensureSession(
      (s) => Boolean(s?.accessToken) && !this.needsProactiveRefresh(s),
      async (current) => {
        const tokenToRefresh = current?.accessToken ?? baseSession.accessToken;
        return this.refreshLongLivedToken(tokenToRefresh, signal);
      },
      signal,
    );
    return refreshed.accessToken;
  }

  async refreshLongLivedToken(currentToken?: string, signal?: AbortSignal): Promise<StoredSessionRecord> {
    const token = currentToken ?? this.credentials.auth.accessToken;
    const params = new URLSearchParams({
      grant_type: "th_refresh_token",
      access_token: token,
    });
    const res = await this.http.requestJson<{ access_token?: string; expires_in?: number }>(
      `${this.baseUrl}/refresh_access_token?${params.toString()}`,
      { method: "GET", signal },
    );
    if (res.status < 200 || res.status >= 300 || !res.data?.access_token) {
      throw classifyThreadsError(res.status, res.data, res.rateLimit);
    }
    const nowMs = this.now();
    const expiresInSec = res.data.expires_in ?? 60 * 24 * 60 * 60;
    return {
      format: SESSION_FORMAT,
      platform: "threads",
      accountId: this.cachedUserId ?? this.credentials.account?.username ?? "me",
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
  ): Promise<{ data: T; rateLimit?: ThreadsFeedResult["rateLimit"] }> {
    const token = await this.getAccessToken(signal);
    const cleanPath = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };
    let url = `${this.baseUrl}${cleanPath}`;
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
      throw classifyThreadsError(res.status, res.data, res.rateLimit);
    }
    return { data: res.data, rateLimit: res.rateLimit };
  }

  async getMe(signal?: AbortSignal): Promise<ThreadsProfile> {
    const { data } = await this.requestGraph<Record<string, unknown>>(
      "GET",
      "/me",
      { fields: "id,username,name,threads_profile_picture_url,threads_biography" },
      signal,
    );
    const id = String(data["id"] ?? "");
    if (!id) throw new PubKitError("api.http", "Threads /me response missing id.");
    this.cachedUserId = id;
    return {
      id,
      username: String(data["username"] ?? ""),
      ...(typeof data["name"] === "string" ? { name: data["name"] } : {}),
      ...(typeof data["threads_biography"] === "string" ? { biography: data["threads_biography"] } : {}),
      ...(typeof data["threads_profile_picture_url"] === "string"
        ? { profilePictureUrl: data["threads_profile_picture_url"] }
        : {}),
    };
  }

  private async resolveUserId(signal?: AbortSignal): Promise<string> {
    if (this.cachedUserId) return this.cachedUserId;
    const me = await this.getMe(signal);
    return me.id;
  }

  private async pollContainer(creationId: string, signal?: AbortSignal): Promise<void> {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const { data } = await this.requestGraph<Record<string, unknown>>(
        "GET",
        `/${encodeURIComponent(creationId)}`,
        { fields: "id,status,error_message" },
        signal,
      );
      const status = String(data["status"] ?? "").toUpperCase();
      if (status === "FINISHED" || status === "PUBLISHED") return;
      if (status === "ERROR" || status === "EXPIRED") {
        const errMsg = String(data["error_message"] ?? status);
        throw classifyContainerStatusError(errMsg);
      }
      await this.sleep(2_000, signal);
    }
    throw new PubKitError("api.timeout", `Timed out waiting for Threads container ${creationId}.`);
  }

  async post(input: ThreadsPostInput, signal?: AbortSignal): Promise<ThreadsPostRecord> {
    const check = validateThreadsPost(input);
    if (!check.valid) {
      const msg = check.issues
        .filter((i) => i.severity === "error")
        .map((i) => i.message)
        .join("; ");
      throw new PubKitError("validation.failed", `Threads post validation failed: ${msg}`, {
        details: { issues: check.issues },
      });
    }

    const userId = await this.resolveUserId(signal);
    const mediaType = inferThreadsMediaType(input);
    const text = check.normalizedText!;

    const baseParams: Record<string, string> = { media_type: mediaType };
    if (text.length > 0) baseParams["text"] = text;
    if (input.linkAttachment) baseParams["link_attachment"] = input.linkAttachment;
    if (input.topicTag) baseParams["topic_tag"] = input.topicTag.trim();
    if (input.replyToId) baseParams["reply_to_id"] = input.replyToId;
    if (input.quotePostId) baseParams["quote_post_id"] = input.quotePostId;
    if (input.replyControl) baseParams["reply_control"] = input.replyControl;
    if (input.isGhostPost) baseParams["is_ghost_post"] = "true";
    if (input.isMadeWithAi) baseParams["is_made_with_ai"] = "true";
    if (input.textAttachment) {
      baseParams["text_attachment"] = JSON.stringify({
        plaintext: input.textAttachment.plaintext,
        ...(input.textAttachment.linkAttachmentUrl
          ? { link_attachment_url: input.textAttachment.linkAttachmentUrl }
          : {}),
        ...(input.textAttachment.textWithStylingInfo
          ? {
              text_with_styling_info: input.textAttachment.textWithStylingInfo.map((s) => ({
                offset: s.offset,
                length: s.length,
                styling_info: s.stylingInfo,
              })),
            }
          : {}),
      });
    }
    if (input.pollAttachment) {
      baseParams["poll_attachment"] = JSON.stringify({
        option_a: input.pollAttachment.optionA,
        option_b: input.pollAttachment.optionB,
        ...(input.pollAttachment.optionC ? { option_c: input.pollAttachment.optionC } : {}),
        ...(input.pollAttachment.optionD ? { option_d: input.pollAttachment.optionD } : {}),
      });
    }
    if (input.textEntities && input.textEntities.length > 0) {
      baseParams["text_entities"] = JSON.stringify(
        input.textEntities.map((e) => ({
          entity_type: e.entityType,
          offset: e.offset,
          length: e.length,
        })),
      );
    }

    // Fast path: 1-step `auto_publish_text=true` for TEXT posts
    if (mediaType === "TEXT" && (input.autoPublishText ?? true)) {
      baseParams["auto_publish_text"] = "true";
      const { data } = await this.requestGraph<{ id?: string }>(
        "POST",
        `/${encodeURIComponent(userId)}/threads`,
        baseParams,
        signal,
      );
      if (!data?.id) throw new PubKitError("api.http", "Threads auto_publish_text response missing id.");
      this.logger?.info("threads.post.created", "Created Threads text post via auto_publish_text", { id: data.id });
      return {
        id: data.id,
        mediaType: "TEXT_POST",
        text,
        timestamp: new Date(this.now()).toISOString(),
        ...(input.topicTag ? { topicTag: input.topicTag.trim() } : {}),
        ...(input.isGhostPost ? { isGhostPost: true } : {}),
        ...(input.replyToId ? { repliedToId: input.replyToId, isReply: true } : {}),
      };
    }

    // Carousel path: create children (NEVER passing is_made_with_ai on children) -> parent -> poll -> publish
    if (mediaType === "CAROUSEL") {
      const childIds: string[] = [];
      for (const child of input.carouselItems!) {
        const cParams: Record<string, string> = {
          media_type: child.mediaType,
          is_carousel_item: "true",
        };
        if (child.mediaType === "IMAGE" && child.imageUrl) cParams["image_url"] = child.imageUrl;
        if (child.mediaType === "VIDEO" && child.videoUrl) cParams["video_url"] = child.videoUrl;
        if (child.altText) cParams["alt_text"] = child.altText;
        if (child.isSpoilerMedia) cParams["is_spoiler_media"] = "true";
        const { data: childData } = await this.requestGraph<{ id?: string }>(
          "POST",
          `/${encodeURIComponent(userId)}/threads`,
          cParams,
          signal,
        );
        if (!childData?.id) throw new PubKitError("api.http", "Threads carousel child creation failed.");
        await this.pollContainer(childData.id, signal);
        childIds.push(childData.id);
      }
      baseParams["children"] = childIds.join(",");
    } else if (mediaType === "IMAGE") {
      baseParams["image_url"] = input.imageUrl!;
      if (input.altText) baseParams["alt_text"] = input.altText;
      if (input.isSpoilerMedia) baseParams["is_spoiler_media"] = "true";
    } else if (mediaType === "VIDEO") {
      baseParams["video_url"] = input.videoUrl!;
      if (input.altText) baseParams["alt_text"] = input.altText;
      if (input.isSpoilerMedia) baseParams["is_spoiler_media"] = "true";
    }

    const { data: container } = await this.requestGraph<{ id?: string }>(
      "POST",
      `/${encodeURIComponent(userId)}/threads`,
      baseParams,
      signal,
    );
    if (!container?.id) throw new PubKitError("api.http", "Threads container creation response missing id.");
    await this.pollContainer(container.id, signal);

    const { data: pub } = await this.requestGraph<{ id?: string }>(
      "POST",
      `/${encodeURIComponent(userId)}/threads_publish`,
      { creation_id: container.id },
      signal,
    );
    if (!pub?.id) throw new PubKitError("api.http", "Threads threads_publish response missing id.");
    this.logger?.info("threads.post.created", "Published Threads container", { id: pub.id, media_type: mediaType });
    return {
      id: pub.id,
      mediaType,
      text,
      timestamp: new Date(this.now()).toISOString(),
      ...(input.topicTag ? { topicTag: input.topicTag.trim() } : {}),
      ...(input.replyToId ? { repliedToId: input.replyToId, isReply: true } : {}),
    };
  }

  /**
   * Publishes a multi-post Threads reply chain serially after pre-validating ALL items.
   * Returns a structured ThreadReceipt so partial failures never hide published IDs.
   */
  async thread(
    items: readonly ThreadsPostInput[],
    options: ThreadsThreadOptions = {},
  ): Promise<ThreadReceipt<ThreadsPostRecord>> {
    const preflight = this.validateThread(items);
    if (!preflight.valid) {
      const errors = preflight.results.flatMap((r, idx) =>
        r.issues.filter((i) => i.severity === "error").map((i) => `[item ${idx}] ${i.message}`),
      );
      throw new PubKitError(
        "validation.failed",
        `Threads chain validation failed before publishing item 0: ${errors.join("; ")}`,
        { details: { results: preflight.results } },
      );
    }

    const delayMs = options.delayMs ?? 1_000;
    const completed: ThreadReceipt<ThreadsPostRecord>["completed"] = [];
    let replyToId = items[0]!.replyToId;

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const effective: ThreadsPostInput = replyToId ? { ...item, replyToId } : item;
      try {
        if (i > 0 && delayMs > 0) {
          await this.sleep(delayMs, options.signal);
        }
        const created = await this.post(effective, options.signal);
        completed.push({ index: i, result: created });
        replyToId = created.id;
      } catch (err) {
        const pkErr = err instanceof PubKitError ? err : new PubKitError("api.http", String(err), { cause: err });
        this.logger?.error(
          "threads.thread.failed",
          `Threads chain failed at item ${i} (${completed.length} published)`,
          { failed_index: i, completed_count: completed.length, code: pkErr.code },
          pkErr,
        );
        return {
          ok: false,
          partial: completed.length > 0,
          completed,
          failedIndex: i,
          error: {
            code: pkErr.code,
            message: pkErr.message,
            ...(pkErr.httpStatus !== undefined ? { httpStatus: pkErr.httpStatus } : {}),
            ...(pkErr.rateLimit ? { rateLimit: pkErr.rateLimit } : {}),
          },
        };
      }
    }

    return { ok: true, partial: false, completed };
  }

  async repost(mediaId: string, signal?: AbortSignal): Promise<{ id: string }> {
    const { data } = await this.requestGraph<{ id?: string }>(
      "POST",
      `/${encodeURIComponent(mediaId)}/repost`,
      undefined,
      signal,
    );
    if (!data?.id) throw new PubKitError("api.http", "Threads repost response missing id.");
    return { id: data.id };
  }

  async delete(mediaId: string, signal?: AbortSignal): Promise<{ id: string; deleted: boolean }> {
    const { data } = await this.requestGraph<{ success?: boolean; deleted_id?: string }>(
      "DELETE",
      `/${encodeURIComponent(mediaId)}`,
      undefined,
      signal,
    );
    return { id: data?.deleted_id ?? mediaId, deleted: data?.success ?? true };
  }

  async getQuota(signal?: AbortSignal): Promise<ThreadsQuotaSnapshot> {
    const userId = await this.resolveUserId(signal);
    const { data } = await this.requestGraph<{ data?: Array<Record<string, unknown>> }>(
      "GET",
      `/${encodeURIComponent(userId)}/threads_publishing_limit`,
      { fields: "quota_usage,config,reply_quota_usage,reply_config,delete_quota_usage,delete_config" },
      signal,
    );
    const row = data?.data?.[0] ?? {};
    const cfg = row["config"] as Record<string, unknown> | undefined;
    const replyCfg = row["reply_config"] as Record<string, unknown> | undefined;
    const delCfg = row["delete_config"] as Record<string, unknown> | undefined;
    return {
      quotaUsage: typeof row["quota_usage"] === "number" ? row["quota_usage"] : undefined,
      quotaTotal: typeof cfg?.["quota_total"] === "number" ? cfg["quota_total"] : undefined,
      quotaDuration: typeof cfg?.["quota_duration"] === "number" ? cfg["quota_duration"] : undefined,
      replyQuotaUsage: typeof row["reply_quota_usage"] === "number" ? row["reply_quota_usage"] : undefined,
      replyQuotaTotal: typeof replyCfg?.["quota_total"] === "number" ? replyCfg["quota_total"] : undefined,
      deleteQuotaUsage: typeof row["delete_quota_usage"] === "number" ? row["delete_quota_usage"] : undefined,
      deleteQuotaTotal: typeof delCfg?.["quota_total"] === "number" ? delCfg["quota_total"] : undefined,
    };
  }

  private async paginateEdge(
    edgePath: string,
    extraParams: Record<string, string>,
    options: { maxPages: number; maxItems: number; isGhostPost?: boolean; signal?: AbortSignal },
  ): Promise<ThreadsFeedResult> {
    const items: ThreadsPostRecord[] = [];
    const seen = new Set<string>();
    let after: string | undefined;
    let pagesFetched = 0;
    let hasMore = false;
    let lastRateLimit: ThreadsFeedResult["rateLimit"];

    while (pagesFetched < options.maxPages && items.length < options.maxItems) {
      const limit = Math.min(100, options.maxItems - items.length);
      const params: Record<string, string> = {
        fields: THREAD_FIELDS,
        limit: String(limit),
        ...extraParams,
      };
      if (after) params["after"] = after;

      const { data, rateLimit } = await this.requestGraph<{
        data?: Array<Record<string, unknown>>;
        paging?: { cursors?: { after?: string }; next?: string };
      }>("GET", edgePath, params, options.signal);

      pagesFetched += 1;
      lastRateLimit = rateLimit;

      const rows = data?.data ?? [];
      for (const row of rows) {
        const rec = normalizeThreadsPost(row, options.isGhostPost);
        if (!rec.id || seen.has(rec.id)) continue;
        seen.add(rec.id);
        items.push(rec);
        if (items.length >= options.maxItems) break;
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

    return { items, nextCursor: after ?? null, hasMore, pagesFetched, rateLimit: lastRateLimit };
  }

  /**
   * Disjoint own-activity audit combining `/{userId}/threads` (posts + REPOST_FACADE),
   * `/{userId}/replies` (own replies), and optional `/{userId}/ghost_posts`.
   */
  async getActivity(options: ThreadsActivityOptions = {}): Promise<ThreadsFeedResult> {
    const userId = await this.resolveUserId(options.signal);
    const maxPages = options.maxPages ?? 5;
    const maxItems = options.maxItems ?? 250;
    const rangeParams: Record<string, string> = {};
    if (options.since) rangeParams["since"] = options.since;
    if (options.until) rangeParams["until"] = options.until;

    const merged: ThreadsPostRecord[] = [];
    const seen = new Set<string>();
    let totalPages = 0;
    let hasMore = false;
    let lastRateLimit: ThreadsFeedResult["rateLimit"];

    const mergeFrom = (res: ThreadsFeedResult) => {
      totalPages += res.pagesFetched;
      hasMore = hasMore || res.hasMore;
      lastRateLimit = res.rateLimit ?? lastRateLimit;
      for (const item of res.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        merged.push(item);
      }
    };

    mergeFrom(
      await this.paginateEdge(`/${encodeURIComponent(userId)}/threads`, rangeParams, {
        maxPages,
        maxItems,
        signal: options.signal,
      }),
    );

    if (options.includeReplies ?? true) {
      mergeFrom(
        await this.paginateEdge(`/${encodeURIComponent(userId)}/replies`, rangeParams, {
          maxPages,
          maxItems,
          signal: options.signal,
        }),
      );
    }

    if (options.includeGhostPosts) {
      mergeFrom(
        await this.paginateEdge(`/${encodeURIComponent(userId)}/ghost_posts`, rangeParams, {
          maxPages,
          maxItems,
          isGhostPost: true,
          signal: options.signal,
        }),
      );
    }

    return {
      items: merged,
      nextCursor: null,
      hasMore,
      pagesFetched: totalPages,
      rateLimit: lastRateLimit,
    };
  }

  /**
   * Fetches Threads post insights; explicitly sets `saves: null` because the Threads API
   * does not expose saves on insights endpoints.
   */
  async getInsights(mediaId: string, signal?: AbortSignal): Promise<ThreadsMetrics> {
    const { data } = await this.requestGraph<{
      data?: Array<{ name?: string; values?: Array<{ value?: number }>; total_value?: { value?: number } }>;
    }>(
      "GET",
      `/${encodeURIComponent(mediaId)}/insights`,
      { metric: "views,likes,replies,reposts,quotes,shares" },
      signal,
    );

    const values = new Map<string, number>();
    for (const entry of data?.data ?? []) {
      const name = entry.name;
      if (!name) continue;
      const val = entry.total_value?.value ?? entry.values?.[0]?.value;
      if (typeof val === "number") values.set(name, val);
    }

    return {
      views: values.get("views") ?? null,
      likes: values.get("likes") ?? null,
      replies: values.get("replies") ?? null,
      reposts: values.get("reposts") ?? null,
      quotes: values.get("quotes") ?? null,
      shares: values.get("shares") ?? null,
      saves: null,
    };
  }

  async getAccountInsights(
    options: { since?: string; until?: string; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    const userId = await this.resolveUserId(options.signal);
    const params: Record<string, string> = {
      metric: "views,likes,replies,reposts,quotes,followers_count",
    };
    if (options.since) params["since"] = options.since;
    if (options.until) params["until"] = options.until;
    const { data } = await this.requestGraph<Record<string, unknown>>(
      "GET",
      `/${encodeURIComponent(userId)}/threads_insights`,
      params,
      options.signal,
    );
    return data;
  }

  async sync(storageInput: StorageLayout, options: ThreadsSyncOptions = {}): Promise<ThreadsSyncResult> {
    const layout = resolveStorageLayout(storageInput);
    const userId = await this.resolveUserId(options.signal);
    const existingState = await readSyncState(layout.stateFile, "threads");
    const knownIds = new Set<string>(existingState?.knownIds ?? []);
    let watermark = {
      newestId: existingState?.newestId ?? null,
      newestCreatedAt: existingState?.newestCreatedAt ?? null,
    };

    const fullSync = options.fullSync ?? false;
    const refreshExisting = options.refreshExisting ?? false;

    const activity = await this.getActivity({
      includeReplies: options.includeReplies ?? true,
      includeGhostPosts: options.includeGhostPosts ?? false,
      since: options.since,
      until: options.until,
      maxPages: options.maxPages ?? 5,
      maxItems: options.maxItems ?? 250,
      signal: options.signal,
    });

    const targets: ThreadsPostRecord[] = [];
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

    const persistState = async (updateSyncAt: boolean): Promise<SyncState> => {
      const next: SyncState = {
        format: SYNC_STATE_FORMAT,
        platform: "threads",
        accountId: userId,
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
        const postToSave: ThreadsPostRecord = { ...post };

        if (options.hydrateMetrics) {
          postToSave.metrics = await this.getInsights(postToSave.id, options.signal);
        }

        if (wantMedia && postToSave.media && postToSave.media.length > 0) {
          const updatedMedia: ThreadsMediaRecord[] = [];
          for (const m of postToSave.media) {
            const destPath = resolveMediaFilePath(layout, {
              postId: postToSave.id,
              mediaId: m.id,
              kind: m.kind,
              ext: extFromMedia(m.kind, m.downloadUrl ?? m.canonicalUrl),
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
            } else if (m.downloadUrl) {
              const dl = await this.http.downloadBinaryAtomic(m.downloadUrl, destPath, { signal: options.signal });
              mediaDownloaded += 1;
              updatedMedia.push({
                ...m,
                localPath: path.relative(layout.postsDir, destPath),
                sha256: dl.sha256,
                bytes: dl.bytes,
              });
            } else {
              updatedMedia.push(m);
            }
          }
          postToSave.media = updatedMedia;
        }

        // Strip volatile signed query URLs before writing Canonical JSON
        postToSave.media = stripDownloadUrls(postToSave.media);

        const postPath = resolvePostFilePath(layout, { id: postToSave.id, createdAt: postToSave.timestamp });
        const metaPath = resolveMetadataFilePath(layout, { id: postToSave.id, createdAt: postToSave.timestamp });

        if (metaPath) {
          const { metrics, media, ...corePost } = postToSave;
          const pRes = await writeCanonicalJsonIfChanged(postPath, corePost);
          const mRes = await writeCanonicalJsonIfChanged(metaPath, {
            id: postToSave.id,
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
    options: ThreadsRefreshMetricsOptions = {},
  ): Promise<ThreadsRefreshMetricsResult> {
    const layout = resolveStorageLayout(storageInput);
    const existingState = await readSyncState(layout.stateFile, "threads");
    const ids = options.ids && options.ids.length > 0 ? options.ids : (existingState?.knownIds ?? []);
    if (ids.length === 0) {
      return { checked: 0, updated: 0, unchanged: 0, failedIds: [] };
    }

    const cutoffMs = options.recentDays !== undefined ? this.now() - options.recentDays * 24 * 60 * 60 * 1000 : null;
    let updated = 0;
    let unchanged = 0;
    let checked = 0;
    const failedIds: string[] = [];

    for (const id of ids) {
      throwIfAborted(options.signal);
      // Locate post to read its timestamp for year/month routing
      try {
        const { data: postRaw } = await this.requestGraph<Record<string, unknown>>(
          "GET",
          `/${encodeURIComponent(id)}`,
          { fields: "id,timestamp" },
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
          const res = await writeCanonicalJsonIfChanged(metaPath, { ...prevMeta, id, metrics });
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

  async search(query: string, options: ThreadsSearchOptions = {}): Promise<ThreadsFeedResult> {
    const q = query.trim();
    if (!q) throw new PubKitError("args.invalid", "Threads search query cannot be empty.");
    const params: Record<string, string> = { q };
    if (options.searchType) params["search_type"] = options.searchType;
    if (options.searchMode) params["search_mode"] = options.searchMode;
    if (options.mediaType) params["media_type"] = options.mediaType;
    if (options.since) params["since"] = options.since;
    if (options.until) params["until"] = options.until;
    return this.paginateEdge("/keyword_search", params, {
      maxPages: options.maxPages ?? 3,
      maxItems: options.maxItems ?? 50,
      signal: options.signal,
    });
  }

  async lookupProfile(username: string, signal?: AbortSignal): Promise<ThreadsProfile> {
    const clean = username.replace(/^@/, "").trim();
    const { data } = await this.requestGraph<Record<string, unknown>>(
      "GET",
      "/profile_lookup",
      { username: clean },
      signal,
    );
    return {
      id: String(data["id"] ?? clean),
      username: String(data["username"] ?? clean),
      ...(typeof data["name"] === "string" ? { name: data["name"] } : {}),
      ...(typeof data["biography"] === "string" ? { biography: data["biography"] } : {}),
      ...(typeof data["profile_picture_url"] === "string" ? { profilePictureUrl: data["profile_picture_url"] } : {}),
      ...(typeof data["follower_count"] === "number" ? { followerCount: data["follower_count"] } : {}),
      ...(typeof data["is_verified"] === "boolean" ? { isVerified: data["is_verified"] } : {}),
    };
  }

  async getProfilePosts(
    username: string,
    options: { maxPages?: number; maxItems?: number; signal?: AbortSignal } = {},
  ): Promise<ThreadsFeedResult> {
    const clean = username.replace(/^@/, "").trim();
    return this.paginateEdge(
      "/profile_posts",
      { username: clean },
      { maxPages: options.maxPages ?? 3, maxItems: options.maxItems ?? 50, signal: options.signal },
    );
  }

  async getReplies(
    mediaId: string,
    options: { reverse?: boolean; maxPages?: number; maxItems?: number; signal?: AbortSignal } = {},
  ): Promise<ThreadsFeedResult> {
    return this.paginateEdge(
      `/${encodeURIComponent(mediaId)}/replies`,
      options.reverse !== undefined ? { reverse: String(options.reverse) } : {},
      { maxPages: options.maxPages ?? 3, maxItems: options.maxItems ?? 50, signal: options.signal },
    );
  }

  async getConversation(
    mediaId: string,
    options: { reverse?: boolean; maxPages?: number; maxItems?: number; signal?: AbortSignal } = {},
  ): Promise<ThreadsFeedResult> {
    return this.paginateEdge(
      `/${encodeURIComponent(mediaId)}/conversation`,
      options.reverse !== undefined ? { reverse: String(options.reverse) } : {},
      { maxPages: options.maxPages ?? 3, maxItems: options.maxItems ?? 50, signal: options.signal },
    );
  }

  async hideReply(replyId: string, hide: boolean, signal?: AbortSignal): Promise<{ id: string; hidden: boolean }> {
    await this.requestGraph(
      "POST",
      `/${encodeURIComponent(replyId)}/manage_reply`,
      { hide: String(hide) },
      signal,
    );
    return { id: replyId, hidden: hide };
  }
}

export function createThreadsClient(options: ThreadsClientOptions): ThreadsClient {
  return new ThreadsClient(options);
}
