/**
 * Meta Threads API client (`graph.threads.net/v1.0`) using shared Meta Graph helpers and archive sync.
 */

import { collectCredentialSecrets } from "../../core/credentials.ts";
import { PubKitError, isPubKitError, throwIfAborted } from "../../core/errors.ts";
import { HttpTransport } from "../../core/http.ts";
import { paginateCursor, pollUntilDone, runThreadLoop } from "../../core/loops.ts";
import { redactString } from "../../core/redact.ts";
import { SESSION_FORMAT, SessionStore, type StoredSessionRecord } from "../../core/session-store.ts";
import { sleep as defaultSleep } from "../../core/sleep.ts";
import { readSyncState, resolveStorageLayout } from "../../core/storage.ts";
import {
  archiveMediaList,
  filterRecentIdsBeforeFetch,
  isFatalSyncError,
  mergeExistingMediaList,
  persistRefreshedMetrics,
  runArchiveSync,
} from "../../core/sync-runner.ts";
import { normalizeUtcTimestamp, stripVolatileUrlQuery } from "../../core/text.ts";
import type { StorageLayout, SyncItemError, ThreadReceipt } from "../../core/types.ts";
import {
  classifyMetaGraphError,
  extFromMediaUrl,
  parseMetaInsightsMap,
  requestMetaGraph,
} from "../meta/graph.ts";
import type {
  ThreadsActivityOptions,
  ThreadsClientOptions,
  ThreadsFeedResult,
  ThreadsMediaRecord,
  ThreadsMetrics,
  ThreadsPostInput,
  ThreadsPostRecord,
  ThreadsProfile,
  ThreadsRefreshMetricsOptions,
  ThreadsRefreshMetricsResult,
  ThreadsSearchOptions,
  ThreadsSyncOptions,
  ThreadsSyncResult,
  ThreadsThreadOptions,
} from "./types.ts";
import { inferThreadsMediaType, validateThreadsPost } from "./validate.ts";

const THREADS_BASE_URL = "https://graph.threads.net/v1.0";
const THREADS_REFRESH_URL = "https://graph.threads.net/refresh_access_token";
const THREADS_MIN_REFRESH_AGE_MS = 24 * 60 * 60 * 1000;
const THREADS_REFRESH_BEFORE_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
const THREADS_CURSOR_PREFIX = "pk1.";

function isSessionExpired(session: StoredSessionRecord | null, nowMs: number): boolean {
  if (!session?.expiresAt) return false;
  const expMs = Date.parse(session.expiresAt);
  return Number.isFinite(expMs) && nowMs >= expMs;
}

function needsProactiveRefresh(session: StoredSessionRecord | null, nowMs: number): boolean {
  if (!session?.accessToken) return false;
  const expMs = session.expiresAt ? Date.parse(session.expiresAt) : NaN;
  if (!Number.isFinite(expMs) || nowMs >= expMs) return false;
  // When issuedAt is omitted, assume token may already be >=24h old once inside the 7-day expiry window.
  const issuedMs = session.issuedAt ? Date.parse(session.issuedAt) : NaN;
  if (Number.isFinite(issuedMs) && nowMs - issuedMs < THREADS_MIN_REFRESH_AGE_MS) {
    return false;
  }
  return expMs - nowMs <= THREADS_REFRESH_BEFORE_EXPIRY_MS;
}

interface ThreadsCursorState {
  t?: string | null;
  r?: string | null;
}

function decodeThreadsCursor(cursor: string | undefined): ThreadsCursorState {
  const trimmed = cursor?.trim();
  if (!trimmed) return {};
  if (!trimmed.startsWith(THREADS_CURSOR_PREFIX)) {
    return { t: trimmed };
  }
  const encoded = trimmed.slice(THREADS_CURSOR_PREFIX.length);
  if (!encoded) {
    throw new PubKitError("args.invalid", "Malformed Threads pagination cursor.");
  }
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Expected object");
    }
    const obj = parsed as Record<string, unknown>;
    const tVal = obj["t"];
    const rVal = obj["r"];
    if (
      (tVal !== undefined && tVal !== null && typeof tVal !== "string") ||
      (rVal !== undefined && rVal !== null && typeof rVal !== "string")
    ) {
      throw new Error("Invalid stream cursor type");
    }
    return {
      ...(tVal !== undefined ? { t: tVal } : {}),
      ...(rVal !== undefined ? { r: rVal } : {}),
    };
  } catch {
    throw new PubKitError("args.invalid", "Malformed Threads pagination cursor.");
  }
}

function encodeThreadsCursor(state: ThreadsCursorState): string {
  return `${THREADS_CURSOR_PREFIX}${Buffer.from(JSON.stringify(state), "utf8").toString("base64url")}`;
}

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
  "quoted_post",
  "reposted_post",
  "link_attachment_url",
  "text_attachment",
  "poll_attachment",
  "topic_tag",
  "alt_text",
].join(",");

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
  return new PubKitError("media.processingFailed", `Threads container processing failed: ${errorMessage}`, {
    details: { errorMessage },
  });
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

function normalizeThreadsPost(raw: Record<string, unknown>): ThreadsPostRecord {
  const media = normalizeThreadsMedia(raw);
  const rootPost = raw["root_post"] as { id?: string } | undefined;
  const repliedTo = raw["replied_to"] as { id?: string } | undefined;
  const quotedPost = raw["quoted_post"] as { id?: string } | undefined;
  const repostedPost = raw["reposted_post"] as { id?: string } | undefined;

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
    ...(typeof raw["topic_tag"] === "string" ? { topicTag: raw["topic_tag"] } : {}),
    ...(typeof raw["alt_text"] === "string" ? { altText: raw["alt_text"] } : {}),
    ...(rootPost?.id ? { rootPostId: rootPost.id } : {}),
    ...(repliedTo?.id ? { repliedToId: repliedTo.id } : {}),
    ...(quotedPost?.id ? { quotedPostId: quotedPost.id } : {}),
    ...(repostedPost?.id ? { repostedPostId: repostedPost.id } : {}),
    ...(typeof raw["link_attachment_url"] === "string" ? { linkAttachmentUrl: raw["link_attachment_url"] } : {}),
    ...(raw["text_attachment"] && typeof raw["text_attachment"] === "object"
      ? { textAttachment: raw["text_attachment"] as Record<string, unknown> }
      : {}),
    ...(raw["poll_attachment"] && typeof raw["poll_attachment"] === "object"
      ? { pollAttachment: raw["poll_attachment"] as Record<string, unknown> }
      : {}),
    ...(media.length > 0 ? { media } : {}),
  };
}

export class ThreadsClient {
  private readonly credentials: ThreadsClientOptions["credentials"];
  private readonly http: HttpTransport;
  private readonly sessionStore: SessionStore;
  private readonly sessionAccountId: string;
  private readonly logger?: ThreadsClientOptions["logger"];
  private readonly onWarn: (message: string) => void;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private cachedUserId: string | null;
  private proactiveRefreshFailed = false;

  constructor(options: ThreadsClientOptions) {
    this.credentials = options.credentials;
    this.logger = options.logger;
    this.onWarn = options.onWarn ?? ((msg) => process.stderr.write(`Warning: ${msg}\n`));
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.cachedUserId = options.credentials.account?.userId ?? null;
    const secrets = collectCredentialSecrets(options.credentials);
    options.logger?.addSecrets(secrets);
    this.http = new HttpTransport({
      fetch: options.fetch,
      defaultTimeoutMs: options.timeoutMs,
      logger: options.logger,
      secrets,
      now: this.now,
    });
    this.sessionStore = options.sessionStore ?? new SessionStore({ platform: "threads" });
    // Anchor session binding to immutable identity (never hash rotating access tokens so re-auth succeeds).
    this.sessionAccountId = this.credentials.account?.userId
      ? this.credentials.account.userId
      : this.credentials.account?.username
        ? `user:${this.credentials.account.username}`
        : this.credentials.app?.appId
          ? `app:${this.credentials.app.appId}`
          : "unbound";
    this.sessionStore.setBinding({ accountId: this.sessionAccountId });
  }

  private async getAccessToken(signal?: AbortSignal): Promise<string> {
    const existing = await this.sessionStore.load();
    const credSession: StoredSessionRecord = {
      format: SESSION_FORMAT,
      platform: "threads",
      accountId: this.sessionAccountId,
      accessToken: this.credentials.auth.accessToken,
      ...(this.credentials.auth.issuedAt ? { issuedAt: this.credentials.auth.issuedAt } : {}),
      ...(this.credentials.auth.expiresAt ? { expiresAt: this.credentials.auth.expiresAt } : {}),
    };

    let active = credSession;
    if (existing) {
      const existExp = existing.expiresAt ? Date.parse(existing.expiresAt) : NaN;
      const credExp = credSession.expiresAt ? Date.parse(credSession.expiresAt) : NaN;
      const nowMs = this.now();
      if (!Number.isFinite(existExp) || existExp > nowMs) {
        if (!Number.isFinite(credExp) || !Number.isFinite(existExp) || existExp >= credExp) {
          active = existing;
        }
      }
    }

    this.http.addSecrets([active.accessToken]);

    if (this.proactiveRefreshFailed || !needsProactiveRefresh(active, this.now())) {
      return active.accessToken;
    }

    try {
      const refreshed = await this.sessionStore.ensureSession(
        (s) => {
          if (!s?.accessToken) return false;
          const nowMs = this.now();
          return !isSessionExpired(s, nowMs) && !needsProactiveRefresh(s, nowMs);
        },
        async (current) => {
          const nowMs = this.now();
          const tokenToRefresh =
            current?.accessToken && !isSessionExpired(current, nowMs)
              ? current.accessToken
              : active.accessToken;
          const sp = new URLSearchParams({
            grant_type: "th_refresh_token",
            access_token: tokenToRefresh,
          });
          const res = await this.http.requestJson<{ access_token?: string; expires_in?: number }>(
            `${THREADS_REFRESH_URL}?${sp.toString()}`,
            { method: "GET", signal },
          );
          if (res.status < 200 || res.status >= 300 || !res.data?.access_token) {
            throw classifyMetaGraphError("Threads", res.status, res.data, this.http.getSecrets(), res.rateLimit);
          }
          const refreshedAt = this.now();
          const expiresInSec = res.data.expires_in ?? 60 * 24 * 60 * 60;
          const next: StoredSessionRecord = {
            format: SESSION_FORMAT,
            platform: "threads",
            accountId: this.sessionAccountId,
            accessToken: res.data.access_token,
            issuedAt: new Date(refreshedAt).toISOString(),
            expiresAt: new Date(refreshedAt + expiresInSec * 1000).toISOString(),
          };
          this.http.addSecrets([next.accessToken]);
          return next;
        },
        signal,
      );
      return refreshed.accessToken;
    } catch (err) {
      if (signal?.aborted || (isPubKitError(err) && err.code === "cancelled")) {
        throw err;
      }
      this.proactiveRefreshFailed = true;
      const reason = redactString(err instanceof Error ? err.message : String(err), this.http.getSecrets());
      const message = `Proactive Threads token refresh failed (${reason}); continuing with current unexpired token.`;
      this.logger?.warn("threads.token.refresh_fallback", message, {}, err);
      this.onWarn(message);
      return active.accessToken;
    }
  }

  private async requestGraph<T>(
    method: "GET" | "POST" | "DELETE",
    endpoint: string,
    params?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<{ data: T; rateLimit?: ThreadsFeedResult["rateLimit"] }> {
    const token = await this.getAccessToken(signal);
    return requestMetaGraph<T>({
      platformLabel: "Threads",
      graphBaseUrl: THREADS_BASE_URL,
      method,
      endpoint,
      token,
      queryOrBody: params,
      http: this.http,
      signal,
    });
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
    await pollUntilDone<void>({
      maxAttempts: 150,
      timeoutMessage: `Timed out waiting for Threads container ${creationId}.`,
      timeoutDetails: { creationId },
      sleep: this.sleep,
      signal,
      check: async () => {
        const { data } = await this.requestGraph<Record<string, unknown>>(
          "GET",
          `/${encodeURIComponent(creationId)}`,
          { fields: "id,status,error_message" },
          signal,
        );
        const status = String(data["status"] ?? "").toUpperCase();
        if (status === "FINISHED" || status === "PUBLISHED") return { done: true, value: undefined };
        if (status === "ERROR" || status === "EXPIRED") {
          throw classifyContainerStatusError(String(data["error_message"] ?? status));
        }
        return { done: false };
      },
    });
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

    // Use 1-step `auto_publish_text=true` ONLY for plain TEXT posts.
    const isPlainText =
      mediaType === "TEXT" &&
      !input.linkAttachment &&
      !input.quotePostId &&
      !input.replyToId;

    if (isPlainText && (input.autoPublishText ?? true)) {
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
      };
    }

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
    } else if (mediaType === "VIDEO") {
      baseParams["video_url"] = input.videoUrl!;
      if (input.altText) baseParams["alt_text"] = input.altText;
    }

    const { data: container } = await this.requestGraph<{ id?: string }>(
      "POST",
      `/${encodeURIComponent(userId)}/threads`,
      baseParams,
      signal,
    );
    if (!container?.id) throw new PubKitError("api.http", "Threads container creation response missing id.");
    await this.pollContainer(container.id, signal);

    let pub: { id?: string };
    try {
      const res = await this.requestGraph<{ id?: string }>(
        "POST",
        `/${encodeURIComponent(userId)}/threads_publish`,
        { creation_id: container.id },
        signal,
      );
      pub = res.data;
    } catch (err) {
      if (isPubKitError(err)) {
        throw new PubKitError(err.code, `${err.message} (creationId=${container.id})`, {
          httpStatus: err.httpStatus,
          rateLimit: err.rateLimit,
          details: { ...(err.details ?? {}), creationId: container.id },
        });
      }
      throw err;
    }
    if (!pub?.id) {
      throw new PubKitError("api.http", `Threads threads_publish response missing id (creationId=${container.id}).`, {
        details: { creationId: container.id },
      });
    }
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

  async thread(
    items: readonly ThreadsPostInput[],
    options: ThreadsThreadOptions = {},
  ): Promise<ThreadReceipt<ThreadsPostRecord>> {
    return runThreadLoop({
      platform: "threads",
      platformLabel: "Threads",
      items,
      validateItem: (item) => validateThreadsPost(item),
      buildEffectiveItem: (item, index, completed) => {
        const replyToId = index === 0 ? item.replyToId : completed[index - 1]!.result.id;
        return replyToId ? { ...item, replyToId } : item;
      },
      publishItem: (item, signal) => this.post(item, signal),
      delayMs: options.delayMs ?? 1_000,
      sleep: this.sleep,
      logger: this.logger,
      signal: options.signal,
    });
  }

  async delete(mediaId: string, signal?: AbortSignal): Promise<{ id: string; deleted: boolean }> {
    const cleanId = mediaId.trim();
    if (!/^[A-Za-z0-9_-]+$/.test(cleanId) || cleanId.toLowerCase() === "me") {
      throw new PubKitError("args.invalid", `Invalid Threads media ID: "${mediaId}"`);
    }
    const { data } = await this.requestGraph<{ success?: boolean; deleted_id?: string }>(
      "DELETE",
      `/${encodeURIComponent(cleanId)}`,
      undefined,
      signal,
    );
    return { id: data?.deleted_id ?? cleanId, deleted: data?.success ?? true };
  }

  private async paginateEdge(
    edgePath: string,
    extraParams: Record<string, string>,
    options: { maxPages: number; maxItems: number; cursor?: string; signal?: AbortSignal },
  ): Promise<ThreadsFeedResult> {
    return paginateCursor({
      maxPages: options.maxPages,
      maxItems: options.maxItems,
      initialCursor: options.cursor,
      label: `Threads ${edgePath}`,
      fetchPage: async ({ cursor, remaining }) => {
        const params: Record<string, string> = {
          fields: THREAD_FIELDS,
          limit: String(Math.min(100, remaining)),
          ...extraParams,
        };
        if (cursor) params["after"] = cursor;

        const { data, rateLimit } = await this.requestGraph<{
          data?: Array<Record<string, unknown>>;
          paging?: { cursors?: { after?: string }; next?: string };
        }>("GET", edgePath, params, options.signal);

        const nextCursor = data?.paging?.next ? data?.paging?.cursors?.after : undefined;
        return { rows: data?.data ?? [], nextCursor, rateLimit };
      },
      mapRow: (row) => normalizeThreadsPost(row),
      getKey: (item) => item.id,
    });
  }

  async getActivity(options: ThreadsActivityOptions = {}): Promise<ThreadsFeedResult> {
    const userId = await this.resolveUserId(options.signal);
    const maxPages = options.maxPages ?? 5;
    const maxItems = options.maxItems ?? 250;
    const includeReplies = options.includeReplies ?? true;
    const cursorState = decodeThreadsCursor(options.cursor);
    const rangeParams: Record<string, string> = {};
    if (options.since) rangeParams["since"] = options.since;
    if (options.until) rangeParams["until"] = options.until;

    const byId = new Map<string, ThreadsPostRecord>();
    let totalPages = 0;
    let lastRateLimit: ThreadsFeedResult["rateLimit"];
    let threadsHasMore = false;
    let nextThreadsCursor: string | null = null;
    let repliesHasMore = false;
    let nextRepliesCursor: string | null | undefined;

    const mergeItems = (res: ThreadsFeedResult) => {
      totalPages += res.pagesFetched;
      lastRateLimit = res.rateLimit ?? lastRateLimit;
      for (const item of res.items) {
        if (!byId.has(item.id)) {
          byId.set(item.id, item);
        }
      }
    };

    if (cursorState.t !== null) {
      const threadsRes = await this.paginateEdge(`/${encodeURIComponent(userId)}/threads`, rangeParams, {
        maxPages,
        maxItems,
        cursor: cursorState.t,
        signal: options.signal,
      });
      mergeItems(threadsRes);
      threadsHasMore = threadsRes.hasMore;
      nextThreadsCursor = threadsRes.nextCursor;
    }

    if (includeReplies && cursorState.r !== null) {
      const repliesRes = await this.paginateEdge(`/${encodeURIComponent(userId)}/replies`, rangeParams, {
        maxPages,
        maxItems,
        cursor: cursorState.r,
        signal: options.signal,
      });
      mergeItems(repliesRes);
      repliesHasMore = repliesRes.hasMore;
      nextRepliesCursor = repliesRes.nextCursor;
    }

    const hasMore = threadsHasMore || repliesHasMore;
    let nextCursor: string | null = null;
    if (hasMore) {
      if (!includeReplies) {
        nextCursor = nextThreadsCursor;
      } else {
        nextCursor = encodeThreadsCursor({
          t: threadsHasMore ? nextThreadsCursor : null,
          ...(repliesHasMore
            ? nextRepliesCursor !== undefined
              ? { r: nextRepliesCursor }
              : {}
            : { r: null }),
        });
      }
    }

    return {
      items: [...byId.values()],
      nextCursor,
      hasMore,
      pagesFetched: totalPages,
      rateLimit: lastRateLimit,
    };
  }

  async getInsights(mediaId: string, signal?: AbortSignal): Promise<ThreadsMetrics> {
    const { data } = await this.requestGraph<Record<string, unknown>>(
      "GET",
      `/${encodeURIComponent(mediaId)}/insights`,
      { metric: "views,likes,replies,reposts,quotes,shares" },
      signal,
    );
    const values = parseMetaInsightsMap(data);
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
    const userId = await this.resolveUserId(options.signal);
    const fullSync = options.fullSync ?? false;
    const refreshExisting = options.refreshExisting ?? false;
    const cursor = options.cursor?.trim() || undefined;

    return runArchiveSync<ThreadsPostRecord>({
      platform: "threads",
      accountId: userId,
      storageInput,
      fullSync,
      refreshExisting,
      downloadMedia: options.downloadMedia,
      now: this.now,
      signal: options.signal,
      fetchItems: async () => {
        const activity = await this.getActivity({
          includeReplies: options.includeReplies ?? true,
          since: options.since,
          until: options.until,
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
          boundedWindow: Boolean(options.since || options.until || cursor),
        };
      },
      getId: (item) => item.id,
      getCreatedAt: (item) => item.timestamp,
      prepareItem: async ({ item, existingPost, existingMeta, layout, wantMedia }) => {
        const existingMedia = (existingMeta?.["media"] ?? existingPost?.["media"]) as
          | Record<string, unknown>[]
          | undefined;
        const itemErrors: SyncItemError[] = [];

        let metrics: ThreadsMetrics | undefined =
          item.metrics ?? ((existingMeta ?? existingPost)?.["metrics"] as ThreadsMetrics | undefined);
        if (options.hydrateMetrics) {
          try {
            metrics = await this.getInsights(item.id, options.signal);
          } catch (err) {
            if (isFatalSyncError(err)) throw err;
            const pk = isPubKitError(err) ? err : new PubKitError("api.http", String(err));
            itemErrors.push({ id: item.id, stage: "metrics", code: pk.code, message: pk.message });
          }
        }

        let media = item.media;
        let mediaDownloaded = 0;
        let mediaSkipped = 0;
        let mediaUnavailable = 0;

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
                const m = raw as unknown as ThreadsMediaRecord;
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
            media = archived.media as unknown as ThreadsMediaRecord[];
            mediaDownloaded = archived.downloaded;
            mediaSkipped = archived.skipped;
            mediaUnavailable = archived.unavailable;
            itemErrors.push(...archived.errors);
          } else {
            const stripped = media.map(({ downloadUrl: _drop, ...rest }) => rest);
            media = mergeExistingMediaList(
              stripped as unknown as Record<string, unknown>[],
              existingMedia,
            ) as unknown as ThreadsMediaRecord[];
          }
        } else if (existingMedia && existingMedia.length > 0) {
          media = mergeExistingMediaList([], existingMedia) as unknown as ThreadsMediaRecord[];
        }

        const fullPost: ThreadsPostRecord = {
          ...item,
          ...(metrics ? { metrics } : {}),
          ...(media ? { media } : {}),
        };

        if (layout.metadataDir) {
          const { metrics: mStats, media: md, ...corePost } = fullPost;
          return {
            postObject: corePost as Record<string, unknown>,
            metaObject: {
              id: fullPost.id,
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
    options: ThreadsRefreshMetricsOptions = {},
  ): Promise<ThreadsRefreshMetricsResult> {
    const layout = resolveStorageLayout(storageInput);
    const userId = await this.resolveUserId(options.signal);
    const existingState = await readSyncState(layout.stateFile, {
      platform: "threads",
      accountId: userId,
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
    let updated = 0;
    let unchanged = 0;
    let checked = 0;
    const failedIds: string[] = [];

    for (const id of ids) {
      throwIfAborted(options.signal);
      let ts: string | null = existingState?.knownTimestamps?.[id] ?? null;
      let metrics: ThreadsMetrics;
      try {
        if (!ts) {
          const { data: postRaw } = await this.requestGraph<Record<string, unknown>>(
            "GET",
            `/${encodeURIComponent(id)}`,
            { fields: "id,timestamp" },
            options.signal,
          );
          ts = normalizeUtcTimestamp(postRaw["timestamp"]);
        }
        if (cutoffMs !== null && ts && Date.parse(ts) < cutoffMs) continue;
        metrics = await this.getInsights(id, options.signal);
      } catch (err) {
        // Only treat notFound as per-item missing; propagate auth/rate-limit/cancel/disk errors.
        if (isPubKitError(err) && err.code === "api.notFound") {
          failedIds.push(id);
          continue;
        }
        throw err;
      }

      checked += 1;
      const wrote = await persistRefreshedMetrics({
        layout,
        id,
        createdAt: ts,
        metaPatch: { id, metrics },
        inlinePatch: { metrics },
        fallbackInlineBase: { id, timestamp: ts },
      });
      if (wrote) updated += 1;
      else unchanged += 1;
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
}
