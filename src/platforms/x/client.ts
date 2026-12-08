/**
 * X API v2 client: publishing, pre-validated threads with partial receipts, delta activity,
 * batch metrics (with 30-day private-metric guard), curation, and Git-friendly idempotent sync.
 */

import { access, readFile } from "node:fs/promises";
import path from "node:path";
import {
  HttpTransport,
  PubKitError,
  SYNC_STATE_FORMAT,
  collectCredentialSecrets,
  normalizeUtcTimestamp,
  orderOldestFirst,
  readSyncState,
  resolveMediaFilePath,
  resolveMetadataFilePath,
  resolvePostFilePath,
  resolveStorageLayout,
  sliceCodePoints,
  throwIfAborted,
  unescapeBasicHtmlEntities,
  updateUtcWatermark,
  writeCanonicalJsonIfChanged,
  writeSyncState,
  type StorageLayout,
  type SyncState,
  type ThreadReceipt,
  type ValidationResult,
} from "../../core/index.ts";
import { XAuthProvider, type XAuthCapability } from "./auth.ts";
import { normalizeXMediaObject, pickDownloadUrlAndExt, uploadXMedia } from "./media.ts";
import type {
  XActivityOptions,
  XActivityResult,
  XBatchTweetsResult,
  XClientOptions,
  XMediaRecord,
  XNonPublicMetrics,
  XOrganicMetrics,
  XPartialApiError,
  XPostInput,
  XPostKind,
  XPostRecord,
  XPublicMetrics,
  XReferencedTweet,
  XRefreshMetricsOptions,
  XRefreshMetricsResult,
  XSearchOptions,
  XSyncOptions,
  XSyncResult,
  XThreadOptions,
  XUrlEntity,
  XUserRecord,
} from "./types.ts";
import { validateXPost, validateXSearchQuery } from "./validate.ts";

const DEFAULT_X_BASE_URL = "https://api.x.com";
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

const BASE_TWEET_FIELDS = [
  "created_at",
  "author_id",
  "conversation_id",
  "in_reply_to_user_id",
  "referenced_tweets",
  "entities",
  "note_tweet",
  "attachments",
  "public_metrics",
  "reply_settings",
  "edit_history_tweet_ids",
  "lang",
];

const MEDIA_FIELDS = "media_key,type,url,preview_image_url,alt_text,width,height,duration_ms,variants";

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  throwIfAborted(signal);
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new PubKitError("cancelled", "Operation cancelled during delay.", { cause: signal?.reason }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function classifyTweetKind(refs?: XReferencedTweet[]): XPostKind {
  if (!refs || refs.length === 0) return "post";
  if (refs.some((r) => r.type === "retweeted")) return "repost";
  if (refs.some((r) => r.type === "replied_to")) return "reply";
  if (refs.some((r) => r.type === "quoted")) return "quote";
  return "post";
}

function normalizeTweet(
  raw: Record<string, unknown>,
  mediaByKey?: ReadonlyMap<string, XMediaRecord>,
  usernameHint?: string,
): XPostRecord {
  const id = String(raw["id"] ?? "");
  const noteTweet = raw["note_tweet"] as Record<string, unknown> | undefined;
  const rawText =
    typeof noteTweet?.["text"] === "string"
      ? noteTweet["text"]
      : typeof raw["text"] === "string"
        ? raw["text"]
        : "";

  // Slice entities on the raw HTML-escaped string using Unicode code-point indices BEFORE unescaping.
  const entities = (noteTweet?.["entities"] ?? raw["entities"]) as Record<string, unknown> | undefined;
  let urls: XUrlEntity[] | undefined;
  if (Array.isArray(entities?.["urls"]) && entities["urls"].length > 0) {
    urls = (entities["urls"] as Array<Record<string, unknown>>).map((u) => {
      const start = Number(u["start"] ?? 0);
      const end = Number(u["end"] ?? 0);
      return {
        start,
        end,
        slice: sliceCodePoints(rawText, start, end),
        url: String(u["url"] ?? ""),
        ...(typeof u["expanded_url"] === "string" ? { expandedUrl: u["expanded_url"] } : {}),
        ...(typeof u["display_url"] === "string" ? { displayUrl: u["display_url"] } : {}),
        ...(typeof u["media_key"] === "string" ? { mediaKey: u["media_key"] } : {}),
      };
    });
  }

  const text = unescapeBasicHtmlEntities(rawText);

  let referencedTweets: XReferencedTweet[] | undefined;
  if (Array.isArray(raw["referenced_tweets"]) && raw["referenced_tweets"].length > 0) {
    referencedTweets = (raw["referenced_tweets"] as Array<Record<string, unknown>>)
      .filter((r) => typeof r["id"] === "string" && typeof r["type"] === "string")
      .map((r) => ({
        type: r["type"] as XReferencedTweet["type"],
        id: String(r["id"]),
      }));
  }

  const attachments = raw["attachments"] as Record<string, unknown> | undefined;
  const mediaKeys = Array.isArray(attachments?.["media_keys"])
    ? (attachments["media_keys"] as unknown[]).map((k) => String(k))
    : undefined;

  let media: XMediaRecord[] | undefined;
  if (mediaKeys && mediaByKey) {
    const resolved = mediaKeys
      .map((k) => mediaByKey.get(k))
      .filter((m): m is XMediaRecord => m !== undefined);
    if (resolved.length > 0) media = resolved;
  }

  const pubRaw = raw["public_metrics"] as Record<string, unknown> | undefined;
  const publicMetrics: XPublicMetrics | undefined = pubRaw
    ? {
        retweetCount: Number(pubRaw["retweet_count"] ?? 0),
        replyCount: Number(pubRaw["reply_count"] ?? 0),
        likeCount: Number(pubRaw["like_count"] ?? 0),
        quoteCount: Number(pubRaw["quote_count"] ?? 0),
        bookmarkCount: Number(pubRaw["bookmark_count"] ?? 0),
        impressionCount: Number(pubRaw["impression_count"] ?? 0),
      }
    : undefined;

  const npRaw = raw["non_public_metrics"] as Record<string, unknown> | undefined;
  const nonPublicMetrics: XNonPublicMetrics | undefined = npRaw
    ? {
        ...(npRaw["impression_count"] !== undefined ? { impressionCount: Number(npRaw["impression_count"]) } : {}),
        ...(npRaw["engagements"] !== undefined ? { engagements: Number(npRaw["engagements"]) } : {}),
        ...(npRaw["url_link_clicks"] !== undefined ? { urlLinkClicks: Number(npRaw["url_link_clicks"]) } : {}),
        ...(npRaw["user_profile_clicks"] !== undefined
          ? { userProfileClicks: Number(npRaw["user_profile_clicks"]) }
          : {}),
      }
    : undefined;

  const orgRaw = raw["organic_metrics"] as Record<string, unknown> | undefined;
  const organicMetrics: XOrganicMetrics | undefined = orgRaw
    ? {
        ...(orgRaw["impression_count"] !== undefined ? { impressionCount: Number(orgRaw["impression_count"]) } : {}),
        ...(orgRaw["like_count"] !== undefined ? { likeCount: Number(orgRaw["like_count"]) } : {}),
        ...(orgRaw["reply_count"] !== undefined ? { replyCount: Number(orgRaw["reply_count"]) } : {}),
        ...(orgRaw["retweet_count"] !== undefined ? { retweetCount: Number(orgRaw["retweet_count"]) } : {}),
        ...(orgRaw["url_link_clicks"] !== undefined ? { urlLinkClicks: Number(orgRaw["url_link_clicks"]) } : {}),
        ...(orgRaw["user_profile_clicks"] !== undefined
          ? { userProfileClicks: Number(orgRaw["user_profile_clicks"]) }
          : {}),
      }
    : undefined;

  const editHistory = Array.isArray(raw["edit_history_tweet_ids"])
    ? (raw["edit_history_tweet_ids"] as unknown[])
        .map((v) => String(v))
        .filter((v) => v.length > 0)
    : undefined;

  return {
    id,
    text,
    rawText,
    ...(usernameHint && id ? { url: `https://x.com/${usernameHint}/status/${id}` } : {}),
    createdAt: normalizeUtcTimestamp(raw["created_at"]),
    ...(typeof raw["author_id"] === "string" ? { authorId: raw["author_id"] } : {}),
    ...(typeof raw["conversation_id"] === "string" ? { conversationId: raw["conversation_id"] } : {}),
    ...(typeof raw["in_reply_to_user_id"] === "string" ? { inReplyToUserId: raw["in_reply_to_user_id"] } : {}),
    kind: classifyTweetKind(referencedTweets),
    ...(referencedTweets ? { referencedTweets } : {}),
    ...(mediaKeys && mediaKeys.length > 0 ? { mediaKeys } : {}),
    ...(media ? { media } : {}),
    ...(urls ? { urls } : {}),
    ...(publicMetrics ? { publicMetrics } : {}),
    ...(nonPublicMetrics ? { nonPublicMetrics } : {}),
    ...(organicMetrics ? { organicMetrics } : {}),
    ...(typeof raw["reply_settings"] === "string" ? { replySettings: raw["reply_settings"] } : {}),
    ...(typeof raw["lang"] === "string" ? { lang: raw["lang"] } : {}),
    ...(editHistory && editHistory.length > 0 ? { editHistoryTweetIds: editHistory } : {}),
  };
}

function parseMediaIncludes(payload: Record<string, unknown>): Map<string, XMediaRecord> {
  const map = new Map<string, XMediaRecord>();
  const includes = payload["includes"] as Record<string, unknown> | undefined;
  if (!Array.isArray(includes?.["media"])) return map;
  for (const raw of includes["media"] as Array<Record<string, unknown>>) {
    const rec = normalizeXMediaObject(raw);
    if (rec.mediaKey) map.set(rec.mediaKey, rec);
  }
  return map;
}

function parsePartialErrors(payload: Record<string, unknown>): XPartialApiError[] {
  if (!Array.isArray(payload["errors"])) return [];
  return (payload["errors"] as Array<Record<string, unknown>>).map((e) => ({
    ...(typeof e["resource_id"] === "string" ? { resourceId: e["resource_id"] } : {}),
    ...(typeof e["resource_type"] === "string" ? { resourceType: e["resource_type"] } : {}),
    ...(typeof e["title"] === "string" ? { title: e["title"] } : {}),
    ...(typeof e["detail"] === "string" ? { detail: e["detail"] } : {}),
    ...(typeof e["type"] === "string" ? { type: e["type"] } : {}),
  }));
}

function classifyXHttpError(status: number, body: unknown, rateLimit?: XBatchTweetsResult["rateLimit"]): PubKitError {
  const obj = body && typeof body === "object" ? (body as Record<string, unknown>) : undefined;
  const detail =
    typeof obj?.["detail"] === "string"
      ? obj["detail"]
      : typeof obj?.["title"] === "string"
        ? obj["title"]
        : `HTTP ${status}`;

  if (status === 401) {
    return new PubKitError("auth.failed", `X authentication failed (401): ${detail}`, {
      httpStatus: status,
      rateLimit,
    });
  }
  if (status === 403) {
    const lower = detail.toLowerCase();
    if (
      lower.includes("oauth 1.0a") ||
      lower.includes("scope") ||
      lower.includes("client-not-enrolled")
    ) {
      return new PubKitError("auth.scopeMissing", `X auth/scope rejected (403): ${detail}`, {
        httpStatus: status,
        rateLimit,
      });
    }
    if (
      lower.includes("enterprise") ||
      lower.includes("tier") ||
      lower.includes("reply to a conversation") ||
      lower.includes("not allowed")
    ) {
      return new PubKitError("api.tierRestricted", `X API restriction (403): ${detail}`, {
        httpStatus: status,
        rateLimit,
      });
    }
    return new PubKitError("api.http", `X API refused request (403): ${detail}`, {
      httpStatus: status,
      rateLimit,
    });
  }
  if (status === 404) {
    return new PubKitError("api.notFound", `X resource not found (404): ${detail}`, {
      httpStatus: status,
      rateLimit,
    });
  }
  if (status === 429) {
    return new PubKitError("api.rateLimited", `X API rate limit reached (429): ${detail}`, {
      httpStatus: status,
      rateLimit,
    });
  }
  return new PubKitError("api.http", `X API error (HTTP ${status}): ${detail}`, {
    httpStatus: status,
    rateLimit,
  });
}

function normalizeUser(raw: Record<string, unknown>): XUserRecord {
  const pm = raw["public_metrics"] as Record<string, unknown> | undefined;
  return {
    id: String(raw["id"] ?? ""),
    username: String(raw["username"] ?? ""),
    name: String(raw["name"] ?? ""),
    ...(typeof raw["verified"] === "boolean" ? { verified: raw["verified"] } : {}),
    ...(typeof raw["verified_type"] === "string" ? { verifiedType: raw["verified_type"] } : {}),
    ...(pm
      ? {
          publicMetrics: {
            followersCount: Number(pm["followers_count"] ?? 0),
            followingCount: Number(pm["following_count"] ?? 0),
            tweetCount: Number(pm["tweet_count"] ?? 0),
            listedCount: Number(pm["listed_count"] ?? 0),
            ...(pm["like_count"] !== undefined ? { likeCount: Number(pm["like_count"]) } : {}),
            ...(pm["media_count"] !== undefined ? { mediaCount: Number(pm["media_count"]) } : {}),
          },
        }
      : {}),
  };
}

export class XClient {
  private readonly baseUrl: string;
  private readonly credentials: XClientOptions["credentials"];
  private readonly http: HttpTransport;
  private readonly auth: XAuthProvider;
  private readonly logger?: XClientOptions["logger"];
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private cachedMe: XUserRecord | null = null;

  constructor(options: XClientOptions) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_X_BASE_URL).replace(/\/+$/, "");
    this.credentials = options.credentials;
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    const secrets = collectCredentialSecrets(options.credentials);
    this.http = new HttpTransport({
      fetch: options.fetch,
      defaultTimeoutMs: options.timeoutMs,
      logger: options.logger,
      secrets,
      now: this.now,
    });
    this.auth = new XAuthProvider({
      credentials: options.credentials,
      baseUrl: this.baseUrl,
      http: this.http,
      sessionStore: options.sessionStore,
      now: this.now,
    });
  }

  close(): void {
    // Node's built-in fetch dispatcher manages pooled keep-alive sockets automatically.
  }

  validatePost(input: XPostInput, options?: { checkFiles?: boolean }): ValidationResult {
    return validateXPost(input, options);
  }

  validateThread(items: readonly XPostInput[], options?: { checkFiles?: boolean }): {
    valid: boolean;
    results: ValidationResult[];
    totalEstimatedCostUsd: number;
  } {
    if (items.length === 0) {
      throw new PubKitError("args.invalid", "Thread requires at least one post item.");
    }
    const results = items.map((item) => validateXPost(item, options));
    const totalEstimatedCostUsd = Number(
      results.reduce((acc, r) => acc + (r.estimatedCostUsd ?? 0), 0).toFixed(4),
    );
    return {
      valid: results.every((r) => r.valid),
      results,
      totalEstimatedCostUsd,
    };
  }

  private async apiJson<T>(
    method: string,
    urlStr: string,
    capability: XAuthCapability,
    options: { json?: unknown; signal?: AbortSignal } = {},
  ): Promise<{ data: T; rateLimit?: XBatchTweetsResult["rateLimit"] }> {
    const authHeader = await this.auth.resolveAuthHeader(method, urlStr, capability, options.signal);
    const headers: Record<string, string> = { Authorization: authHeader };
    let body: string | undefined;
    if (options.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.json);
    }
    const res = await this.http.requestJson<T>(urlStr, {
      method,
      headers,
      body,
      signal: options.signal,
    });
    if (res.status < 200 || res.status >= 300) {
      throw classifyXHttpError(res.status, res.data, res.rateLimit);
    }
    return { data: res.data, rateLimit: res.rateLimit };
  }

  async getMe(signal?: AbortSignal): Promise<XUserRecord> {
    if (this.cachedMe) return this.cachedMe;
    const url = `${this.baseUrl}/2/users/me?user.fields=id,name,username,public_metrics,verified,verified_type`;
    const { data } = await this.apiJson<{ data: Record<string, unknown> }>("GET", url, "user-any", { signal });
    const user = normalizeUser(data.data);
    this.cachedMe = user;
    return user;
  }

  async resolveUsers(usernames: readonly string[], signal?: AbortSignal): Promise<XUserRecord[]> {
    const clean = usernames.map((u) => u.replace(/^@/, "").trim()).filter((u) => u.length > 0);
    if (clean.length === 0) {
      throw new PubKitError("args.invalid", "At least one username is required.");
    }
    const out: XUserRecord[] = [];
    for (let i = 0; i < clean.length; i += 100) {
      const chunk = clean.slice(i, i + 100);
      const url = `${this.baseUrl}/2/users/by?usernames=${encodeURIComponent(chunk.join(","))}&user.fields=id,name,username,public_metrics,verified,verified_type`;
      const { data } = await this.apiJson<{ data?: Array<Record<string, unknown>> }>("GET", url, "read-any", {
        signal,
      });
      if (Array.isArray(data.data)) {
        for (const raw of data.data) out.push(normalizeUser(raw));
      }
    }
    return out;
  }

  async post(input: XPostInput, signal?: AbortSignal): Promise<XPostRecord> {
    const check = validateXPost(input, { checkFiles: true });
    if (!check.valid) {
      const msg = check.issues
        .filter((i) => i.severity === "error")
        .map((i) => i.message)
        .join("; ");
      throw new PubKitError("validation.failed", `X post validation failed: ${msg}`, {
        details: { issues: check.issues },
      });
    }

    const mediaIds: string[] = [];
    if (input.media && input.media.length > 0) {
      for (const item of input.media) {
        const uploaded = await uploadXMedia(item, {
          baseUrl: this.baseUrl,
          http: this.http,
          auth: this.auth,
          sleep: this.sleep,
          signal,
        });
        mediaIds.push(uploaded.mediaId);
      }
    }

    const payload: Record<string, unknown> = {};
    if (check.normalizedText && check.normalizedText.length > 0) {
      payload["text"] = check.normalizedText;
    }
    if (mediaIds.length > 0) {
      payload["media"] = { media_ids: mediaIds };
    }
    if (input.replyToId) {
      payload["reply"] = {
        in_reply_to_tweet_id: input.replyToId,
        ...(input.excludeReplyUserIds?.length
          ? { exclude_reply_user_ids: input.excludeReplyUserIds }
          : {}),
      };
    }
    if (input.quoteTweetId) payload["quote_tweet_id"] = input.quoteTweetId;
    if (input.poll) {
      payload["poll"] = {
        options: input.poll.options.map((o) => o.trim()),
        duration_minutes: input.poll.durationMinutes,
      };
    }
    if (input.replySettings) payload["reply_settings"] = input.replySettings;
    if (input.communityId) payload["community_id"] = input.communityId;
    if (input.shareWithFollowers) payload["share_with_followers"] = true;
    if (input.forSuperFollowersOnly) payload["for_super_followers_only"] = true;

    const { data } = await this.apiJson<{ data: Record<string, unknown> }>(
      "POST",
      `${this.baseUrl}/2/tweets`,
      "user-any",
      { json: payload, signal },
    );
    const rec = normalizeTweet(data.data, undefined, this.credentials.account?.username);
    this.logger?.info("x.post.created", "Created X post", {
      id: rec.id,
      media_count: mediaIds.length,
      is_reply: Boolean(input.replyToId),
    });
    return rec;
  }

  /**
   * Publishes a self-reply thread serially.
   * Pre-validates ALL items before publishing item 0, and returns a partial receipt
   * containing every already-published post ID if a later item fails.
   */
  async thread(items: readonly XPostInput[], options: XThreadOptions = {}): Promise<ThreadReceipt<XPostRecord>> {
    const preflight = this.validateThread(items, { checkFiles: true });
    if (!preflight.valid) {
      const errors = preflight.results.flatMap((r, idx) =>
        r.issues.filter((i) => i.severity === "error").map((i) => `[item ${idx}] ${i.message}`),
      );
      throw new PubKitError("validation.failed", `X thread validation failed before posting item 0: ${errors.join("; ")}`, {
        details: { results: preflight.results },
      });
    }

    const delayMs = options.delayMs ?? 2_000;
    const completed: ThreadReceipt<XPostRecord>["completed"] = [];
    let parentId: string | undefined = items[0]!.replyToId;

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const effective: XPostInput = i === 0 ? item : { ...item, replyToId: parentId };
      try {
        if (i > 0 && delayMs > 0) {
          await this.sleep(delayMs, options.signal);
        }
        const created = await this.post(effective, options.signal);
        completed.push({ index: i, result: created });
        parentId = created.id;
      } catch (err) {
        const pkErr = err instanceof PubKitError ? err : new PubKitError("api.http", String(err), { cause: err });
        this.logger?.error(
          "x.thread.failed",
          `X thread failed at item ${i} (${completed.length} already published)`,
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

  async delete(tweetId: string, signal?: AbortSignal): Promise<{ id: string; deleted: boolean }> {
    const cleanId = tweetId.trim();
    if (!/^\d+$/.test(cleanId)) {
      throw new PubKitError("args.invalid", `Invalid X tweet ID: "${tweetId}"`);
    }
    const { data } = await this.apiJson<{ data?: { deleted?: boolean } }>(
      "DELETE",
      `${this.baseUrl}/2/tweets/${encodeURIComponent(cleanId)}`,
      "user-any",
      { signal },
    );
    const deleted = Boolean(data?.data?.deleted);
    this.logger?.info("x.post.deleted", "Deleted X post", { id: cleanId, deleted });
    return { id: cleanId, deleted };
  }

  async getTweets(
    ids: readonly string[],
    options: {
      includeMedia?: boolean;
      includePrivateMetrics?: boolean;
      tweetCreatedAtById?: ReadonlyMap<string, string | null>;
      signal?: AbortSignal;
    } = {},
  ): Promise<XBatchTweetsResult> {
    const clean = [...new Set(ids.map((i) => i.trim()).filter((i) => i.length > 0))];
    if (clean.length === 0) {
      throw new PubKitError("args.invalid", "At least one tweet ID is required.");
    }

    const items: XPostRecord[] = [];
    const errors: XPartialApiError[] = [];
    let lastRateLimit: XBatchTweetsResult["rateLimit"];

    for (let i = 0; i < clean.length; i += 100) {
      const chunk = clean.slice(i, i + 100);
      // Avoid requesting >30d non_public_metrics / organic_metrics when timestamps are known.
      let requestPrivate = Boolean(options.includePrivateMetrics);
      if (requestPrivate && options.tweetCreatedAtById) {
        const nowMs = this.now();
        const allWithin30d = chunk.every((id) => {
          const ts = options.tweetCreatedAtById!.get(id);
          if (!ts) return true;
          const ms = Date.parse(ts);
          return Number.isFinite(ms) && nowMs - ms < THIRTY_DAYS_MS;
        });
        if (!allWithin30d) {
          requestPrivate = false;
        }
      }

      const fields = requestPrivate
        ? [...BASE_TWEET_FIELDS, "non_public_metrics", "organic_metrics"]
        : BASE_TWEET_FIELDS;
      const params = new URLSearchParams({
        ids: chunk.join(","),
        "tweet.fields": fields.join(","),
      });
      if (options.includeMedia) {
        params.set("expansions", "attachments.media_keys");
        params.set("media.fields", MEDIA_FIELDS);
      }

      const capability: XAuthCapability = requestPrivate ? "user-any" : "read-any";
      const { data, rateLimit } = await this.apiJson<Record<string, unknown>>(
        "GET",
        `${this.baseUrl}/2/tweets?${params.toString()}`,
        capability,
        { signal: options.signal },
      );
      lastRateLimit = rateLimit;
      const mediaMap = parseMediaIncludes(data);
      if (Array.isArray(data["data"])) {
        for (const raw of data["data"] as Array<Record<string, unknown>>) {
          items.push(normalizeTweet(raw, mediaMap, this.credentials.account?.username));
        }
      }
      errors.push(...parsePartialErrors(data));
    }

    return { items, errors, rateLimit: lastRateLimit };
  }

  private async resolveTargetUserId(explicitUserId?: string, signal?: AbortSignal): Promise<string> {
    if (explicitUserId) return explicitUserId;
    if (this.credentials.account?.userId) return this.credentials.account.userId;
    const me = await this.getMe(signal);
    return me.id;
  }

  /**
   * Fetches user timeline WITHOUT passing `exclude` so the 3,200 history cap and
   * own self-replies stay intact, classifying post/reply/quote/repost client-side.
   */
  async getActivity(options: XActivityOptions = {}): Promise<XActivityResult> {
    const userId = await this.resolveTargetUserId(options.userId, options.signal);
    const maxPages = options.maxPages ?? 5;
    const maxItems = options.maxItems ?? 100;
    const includeSet = options.includeTypes ? new Set(options.includeTypes) : null;

    const fields = options.includePrivateMetrics
      ? [...BASE_TWEET_FIELDS, "non_public_metrics", "organic_metrics"]
      : BASE_TWEET_FIELDS;

    const items: XPostRecord[] = [];
    const seen = new Set<string>();
    let paginationToken: string | undefined = options.cursor;
    let pagesFetched = 0;
    let newestId: string | null = null;
    let lastRateLimit: XActivityResult["rateLimit"];
    let hasMore = false;

    while (pagesFetched < maxPages && items.length < maxItems) {
      const pageSize = Math.max(5, Math.min(100, maxItems - items.length));
      const params = new URLSearchParams({
        max_results: String(pageSize),
        "tweet.fields": fields.join(","),
      });
      if (options.includeMedia) {
        params.set("expansions", "attachments.media_keys");
        params.set("media.fields", MEDIA_FIELDS);
      }
      if (options.sinceId) {
        params.set("since_id", options.sinceId);
      } else if (options.sinceTime) {
        const norm = normalizeUtcTimestamp(options.sinceTime);
        if (norm) params.set("start_time", norm);
      }
      if (options.untilTime) {
        const norm = normalizeUtcTimestamp(options.untilTime);
        if (norm) params.set("end_time", norm);
      }
      if (paginationToken) {
        params.set("pagination_token", paginationToken);
      }

      const capability: XAuthCapability = options.includePrivateMetrics ? "user-any" : "read-any";
      const { data, rateLimit } = await this.apiJson<Record<string, unknown>>(
        "GET",
        `${this.baseUrl}/2/users/${encodeURIComponent(userId)}/tweets?${params.toString()}`,
        capability,
        { signal: options.signal },
      );
      pagesFetched += 1;
      lastRateLimit = rateLimit;

      const mediaMap = parseMediaIncludes(data);
      const rawItems = Array.isArray(data["data"]) ? (data["data"] as Array<Record<string, unknown>>) : [];
      const meta = data["meta"] as Record<string, unknown> | undefined;
      if (pagesFetched === 1 && typeof meta?.["newest_id"] === "string") {
        newestId = meta["newest_id"];
      }

      for (const raw of rawItems) {
        const rec = normalizeTweet(raw, mediaMap, this.credentials.account?.username);
        if (seen.has(rec.id)) continue;
        seen.add(rec.id);
        if (includeSet && !includeSet.has(rec.kind)) continue;
        items.push(rec);
        if (items.length >= maxItems) break;
      }

      const nextToken = typeof meta?.["next_token"] === "string" ? meta["next_token"] : undefined;
      if (!nextToken || rawItems.length === 0) {
        paginationToken = undefined;
        hasMore = false;
        break;
      }
      paginationToken = nextToken;
      hasMore = true;
    }

    return {
      items,
      newestId,
      nextCursor: paginationToken ?? null,
      hasMore,
      pagesFetched,
      rateLimit: lastRateLimit,
    };
  }

  async search(query: string, options: XSearchOptions = {}): Promise<XActivityResult> {
    const check = validateXSearchQuery(query, { archive: options.archive });
    if (!check.valid) {
      const msg = check.issues.map((i) => i.message).join("; ");
      throw new PubKitError("validation.failed", `Invalid X search query: ${msg}`, {
        details: { issues: check.issues },
      });
    }

    const endpoint = options.archive ? "/2/tweets/search/all" : "/2/tweets/search/recent";
    const maxPages = options.maxPages ?? 3;
    const maxItems = options.maxItems ?? 50;

    const items: XPostRecord[] = [];
    const seen = new Set<string>();
    let nextToken: string | undefined = options.cursor;
    let pagesFetched = 0;
    let newestId: string | null = null;
    let lastRateLimit: XActivityResult["rateLimit"];
    let hasMore = false;

    while (pagesFetched < maxPages && items.length < maxItems) {
      const pageSize = Math.max(10, Math.min(100, maxItems - items.length));
      const params = new URLSearchParams({
        query: check.normalizedText!,
        max_results: String(pageSize),
        "tweet.fields": BASE_TWEET_FIELDS.join(","),
      });
      if (options.sortOrder) params.set("sort_order", options.sortOrder);
      if (options.includeMedia) {
        params.set("expansions", "attachments.media_keys");
        params.set("media.fields", MEDIA_FIELDS);
      }
      if (options.sinceId) params.set("since_id", options.sinceId);
      else if (options.sinceTime) {
        const norm = normalizeUtcTimestamp(options.sinceTime);
        if (norm) params.set("start_time", norm);
      }
      if (options.untilTime) {
        const norm = normalizeUtcTimestamp(options.untilTime);
        if (norm) params.set("end_time", norm);
      }
      // Search endpoints use `next_token` as query parameter (unlike timelines' `pagination_token`).
      if (nextToken) params.set("next_token", nextToken);

      const { data, rateLimit } = await this.apiJson<Record<string, unknown>>(
        "GET",
        `${this.baseUrl}${endpoint}?${params.toString()}`,
        "read-any",
        { signal: options.signal },
      );
      pagesFetched += 1;
      lastRateLimit = rateLimit;

      const mediaMap = parseMediaIncludes(data);
      const rawItems = Array.isArray(data["data"]) ? (data["data"] as Array<Record<string, unknown>>) : [];
      const meta = data["meta"] as Record<string, unknown> | undefined;
      if (pagesFetched === 1 && typeof meta?.["newest_id"] === "string") {
        newestId = meta["newest_id"];
      }

      for (const raw of rawItems) {
        const rec = normalizeTweet(raw, mediaMap);
        if (seen.has(rec.id)) continue;
        seen.add(rec.id);
        items.push(rec);
        if (items.length >= maxItems) break;
      }

      const token = typeof meta?.["next_token"] === "string" ? meta["next_token"] : undefined;
      if (!token || rawItems.length === 0) {
        nextToken = undefined;
        hasMore = false;
        break;
      }
      nextToken = token;
      hasMore = true;
    }

    return { items, newestId, nextCursor: nextToken ?? null, hasMore, pagesFetched, rateLimit: lastRateLimit };
  }

  async getListTweets(listId: string, options: { maxPages?: number; maxItems?: number; cursor?: string; signal?: AbortSignal } = {}): Promise<XActivityResult> {
    const cleanId = listId.trim();
    if (!/^\d+$/.test(cleanId)) {
      throw new PubKitError("args.invalid", `Invalid X list ID: "${listId}"`);
    }
    return this.paginateCollection(
      `${this.baseUrl}/2/lists/${encodeURIComponent(cleanId)}/tweets`,
      "read-any",
      options,
    );
  }

  async getBookmarks(options: { userId?: string; maxPages?: number; maxItems?: number; cursor?: string; signal?: AbortSignal } = {}): Promise<XActivityResult> {
    const userId = await this.resolveTargetUserId(options.userId, options.signal);
    // Bookmarks strictly require OAuth 2.0 User Context (OAuth 1.0a returns 403).
    return this.paginateCollection(
      `${this.baseUrl}/2/users/${encodeURIComponent(userId)}/bookmarks`,
      "oauth2-only",
      options,
    );
  }

  private async paginateCollection(
    baseEndpoint: string,
    capability: XAuthCapability,
    options: { maxPages?: number; maxItems?: number; cursor?: string; signal?: AbortSignal },
  ): Promise<XActivityResult> {
    const maxPages = options.maxPages ?? 3;
    const maxItems = options.maxItems ?? 100;
    const items: XPostRecord[] = [];
    const seen = new Set<string>();
    let paginationToken = options.cursor;
    let pagesFetched = 0;
    let lastRateLimit: XActivityResult["rateLimit"];
    let hasMore = false;

    while (pagesFetched < maxPages && items.length < maxItems) {
      const pageSize = Math.max(1, Math.min(100, maxItems - items.length));
      const params = new URLSearchParams({
        max_results: String(pageSize),
        "tweet.fields": BASE_TWEET_FIELDS.join(","),
      });
      if (paginationToken) params.set("pagination_token", paginationToken);

      const { data, rateLimit } = await this.apiJson<Record<string, unknown>>(
        "GET",
        `${baseEndpoint}?${params.toString()}`,
        capability,
        { signal: options.signal },
      );
      pagesFetched += 1;
      lastRateLimit = rateLimit;

      const rawItems = Array.isArray(data["data"]) ? (data["data"] as Array<Record<string, unknown>>) : [];
      for (const raw of rawItems) {
        const rec = normalizeTweet(raw);
        if (seen.has(rec.id)) continue;
        seen.add(rec.id);
        items.push(rec);
        if (items.length >= maxItems) break;
      }

      const meta = data["meta"] as Record<string, unknown> | undefined;
      const next = typeof meta?.["next_token"] === "string" ? meta["next_token"] : undefined;
      if (!next || rawItems.length === 0) {
        paginationToken = undefined;
        hasMore = false;
        break;
      }
      paginationToken = next;
      hasMore = true;
    }

    return {
      items,
      newestId: items[0]?.id ?? null,
      nextCursor: paginationToken ?? null,
      hasMore,
      pagesFetched,
      rateLimit: lastRateLimit,
    };
  }

  /**
   * Git-friendly, gap-free oldest-to-newest local sync using caller-configurable StorageLayout.
   * Uses selective `attachments.media_keys` expansion ONLY for tweets that actually have media
   * to avoid unnecessary PPU expansion charges on text-only posts.
   */
  async sync(storageInput: StorageLayout, options: XSyncOptions = {}): Promise<XSyncResult> {
    const layout = resolveStorageLayout(storageInput);
    const userId = await this.resolveTargetUserId(options.userId, options.signal);
    const existingState = await readSyncState(layout.stateFile, "x");
    const knownIds = new Set<string>(existingState?.knownIds ?? []);
    let watermark = {
      newestId: existingState?.newestId ?? null,
      newestCreatedAt: existingState?.newestCreatedAt ?? null,
    };

    const fullSync = options.fullSync ?? false;
    const refreshExisting = options.refreshExisting ?? false;
    const useDeltaSinceId = !fullSync && !refreshExisting && watermark.newestId ? watermark.newestId : undefined;

    const activity = await this.getActivity({
      userId,
      sinceId: useDeltaSinceId,
      maxPages: options.maxPages ?? 10,
      maxItems: options.maxItems ?? 200,
      includeMedia: false,
      includePrivateMetrics: options.includePrivateMetrics,
      signal: options.signal,
    });

    const targets: XPostRecord[] = [];
    let skippedKnown = 0;
    for (const item of activity.items) {
      if (!fullSync && !refreshExisting && knownIds.has(item.id)) {
        skippedKnown += 1;
        continue;
      }
      targets.push(item);
    }

    // Selective media metadata hydration ONLY for posts that have mediaKeys.
    const mediaTargetIds = targets.filter((t) => (t.mediaKeys?.length ?? 0) > 0).map((t) => t.id);
    const hydratedMediaByTweetId = new Map<string, XMediaRecord[]>();
    if (mediaTargetIds.length > 0 && (options.downloadMedia || layout.mediaDir || layout.imagesDir || layout.videosDir)) {
      const mediaBatch = await this.getTweets(mediaTargetIds, {
        includeMedia: true,
        signal: options.signal,
      });
      for (const t of mediaBatch.items) {
        if (t.media) hydratedMediaByTweetId.set(t.id, t.media);
      }
    }

    // Hydrate oldest-to-newest so partial interruption never leaves gaps below watermark.
    const ordered = orderOldestFirst(targets);
    let written = 0;
    let unchanged = 0;
    let mediaDownloaded = 0;
    let mediaSkipped = 0;

    const persistState = async (updateSyncAt: boolean): Promise<SyncState> => {
      const next: SyncState = {
        format: SYNC_STATE_FORMAT,
        platform: "x",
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
      for (const item of ordered) {
        throwIfAborted(options.signal);
        const enrichedMedia = hydratedMediaByTweetId.get(item.id) ?? item.media;
        const postToSave: XPostRecord = enrichedMedia ? { ...item, media: enrichedMedia } : { ...item };

        if (postToSave.media && postToSave.media.length > 0 && (options.downloadMedia ?? Boolean(layout.mediaDir || layout.imagesDir || layout.videosDir))) {
          const updatedMedia: XMediaRecord[] = [];
          for (const m of postToSave.media) {
            const picked = pickDownloadUrlAndExt(m);
            if (!picked) {
              updatedMedia.push(m);
              continue;
            }
            const destPath = resolveMediaFilePath(layout, {
              postId: postToSave.id,
              mediaId: m.mediaKey,
              kind: picked.kind,
              ext: picked.ext,
              createdAt: postToSave.createdAt,
            });
            if (!destPath) {
              updatedMedia.push(m);
              continue;
            }
            // Immutable X media: skip HTTP download entirely if file already exists on disk.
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
              const dl = await this.http.downloadBinaryAtomic(picked.url, destPath, {
                signal: options.signal,
              });
              mediaDownloaded += 1;
              updatedMedia.push({
                ...m,
                localPath: path.relative(layout.postsDir, destPath),
                sha256: dl.sha256,
                bytes: dl.bytes,
                mimeType: dl.mimeType,
              });
            }
          }
          postToSave.media = updatedMedia;
        }

        const postPath = resolvePostFilePath(layout, { id: postToSave.id, createdAt: postToSave.createdAt });
        const metaPath = resolveMetadataFilePath(layout, { id: postToSave.id, createdAt: postToSave.createdAt });

        if (metaPath) {
          const { publicMetrics, nonPublicMetrics, organicMetrics, media, ...corePost } = postToSave;
          const pRes = await writeCanonicalJsonIfChanged(postPath, corePost);
          const mRes = await writeCanonicalJsonIfChanged(metaPath, {
            id: postToSave.id,
            ...(publicMetrics ? { publicMetrics } : {}),
            ...(nonPublicMetrics ? { nonPublicMetrics } : {}),
            ...(organicMetrics ? { organicMetrics } : {}),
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
        watermark = updateUtcWatermark(watermark, { id: postToSave.id, createdAt: postToSave.createdAt });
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

  /**
   * Refreshes volatile metrics in batches of 100 IDs and writes back ONLY files whose
   * canonical JSON bytes actually changed.
   */
  async refreshMetrics(
    storageInput: StorageLayout,
    options: XRefreshMetricsOptions = {},
  ): Promise<XRefreshMetricsResult> {
    const layout = resolveStorageLayout(storageInput);
    const existingState = await readSyncState(layout.stateFile, "x");
    const targetIds = options.ids && options.ids.length > 0 ? options.ids : (existingState?.knownIds ?? []);
    if (targetIds.length === 0) {
      return { checked: 0, updated: 0, unchanged: 0, notFoundIds: [] };
    }

    const batch = await this.getTweets(targetIds, {
      includePrivateMetrics: options.includePrivateMetrics ?? true,
      signal: options.signal,
    });
    const byId = new Map(batch.items.map((t) => [t.id, t]));
    const notFoundIds = targetIds.filter((id) => !byId.has(id));

    let updated = 0;
    let unchanged = 0;
    const cutoffMs = options.recentDays !== undefined ? this.now() - options.recentDays * 24 * 60 * 60 * 1000 : null;

    for (const fresh of batch.items) {
      if (cutoffMs !== null && fresh.createdAt) {
        const ms = Date.parse(fresh.createdAt);
        if (Number.isFinite(ms) && ms < cutoffMs) continue;
      }
      const postPath = resolvePostFilePath(layout, { id: fresh.id, createdAt: fresh.createdAt });
      const metaPath = resolveMetadataFilePath(layout, { id: fresh.id, createdAt: fresh.createdAt });

      if (metaPath) {
        let prevMeta: Record<string, unknown> = {};
        try {
          prevMeta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
        } catch {
          // New meta file
        }
        const nextMeta = {
          ...prevMeta,
          id: fresh.id,
          ...(fresh.publicMetrics ? { publicMetrics: fresh.publicMetrics } : {}),
          ...(fresh.nonPublicMetrics ? { nonPublicMetrics: fresh.nonPublicMetrics } : {}),
          ...(fresh.organicMetrics ? { organicMetrics: fresh.organicMetrics } : {}),
        };
        const res = await writeCanonicalJsonIfChanged(metaPath, nextMeta);
        if (res.written) updated += 1;
        else unchanged += 1;
      } else {
        let prevPost: Record<string, unknown> = {};
        try {
          prevPost = JSON.parse(await readFile(postPath, "utf8")) as Record<string, unknown>;
        } catch {
          // Fallback to fresh object
        }
        const merged = {
          ...fresh,
          ...prevPost,
          ...(fresh.publicMetrics ? { publicMetrics: fresh.publicMetrics } : {}),
          ...(fresh.nonPublicMetrics ? { nonPublicMetrics: fresh.nonPublicMetrics } : {}),
          ...(fresh.organicMetrics ? { organicMetrics: fresh.organicMetrics } : {}),
        };
        const res = await writeCanonicalJsonIfChanged(postPath, merged);
        if (res.written) updated += 1;
        else unchanged += 1;
      }
    }

    return { checked: batch.items.length, updated, unchanged, notFoundIds };
  }
}

export function createXClient(options: XClientOptions): XClient {
  return new XClient(options);
}
