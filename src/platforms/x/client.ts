/**
 * X API v2 client: publishing, pre-validated threads with partial receipts, delta activity,
 * batch metrics (with active 30-day private-metric guard), curation, and SoC archive sync.
 */

import {
  HttpTransport,
  PubKitError,
  archiveMediaList,
  collectCredentialSecrets,
  filterRecentIdsBeforeFetch,
  normalizeUtcTimestamp,
  persistRefreshedMetrics,
  readSyncState,
  resolveStorageLayout,
  runArchiveSync,
  sleep as defaultSleep,
  type StorageLayout,
  type SyncItemError,
  type ThreadReceipt,
  type ValidationResult,
} from "../../core/index.ts";
import { XAuthProvider, type XAuthCapability } from "./auth.ts";
import { pickDownloadUrlAndExt, uploadXMedia } from "./media.ts";
import {
  classifyXHttpError,
  deriveXSnowflakeTimestampMs,
  normalizeTweet,
  normalizeUser,
  parseMediaIncludes,
  parsePartialErrors,
} from "./normalize.ts";
import type {
  XActivityOptions,
  XActivityResult,
  XBatchTweetsResult,
  XClientOptions,
  XMediaRecord,
  XPartialApiError,
  XPostInput,
  XPostRecord,
  XRefreshMetricsOptions,
  XRefreshMetricsResult,
  XSearchOptions,
  XSyncOptions,
  XSyncResult,
  XThreadOptions,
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

function requireTimestamp(value: string | undefined, name: string): string | undefined {
  if (value === undefined) return undefined;
  const norm = normalizeUtcTimestamp(value);
  if (!norm) {
    throw new PubKitError("args.invalid", `Invalid ISO timestamp for ${name}: "${value}"`);
  }
  return norm;
}

export class XClient {
  private readonly baseUrl: string;
  private readonly credentials: XClientOptions["credentials"];
  private readonly http: HttpTransport;
  private readonly auth: XAuthProvider;
  private readonly logger?: XClientOptions["logger"];
  private readonly uploadTimeoutMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private cachedMe: XUserRecord | null = null;

  constructor(options: XClientOptions) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_X_BASE_URL).replace(/\/+$/, "");
    this.credentials = options.credentials;
    this.logger = options.logger;
    this.uploadTimeoutMs = options.timeoutMs ?? 120_000;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    const secrets = collectCredentialSecrets(options.credentials);
    options.logger?.addSecrets(secrets);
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
    method: "GET" | "POST" | "DELETE",
    url: string,
    capability: XAuthCapability,
    options: { body?: Record<string, unknown>; signal?: AbortSignal } = {},
  ): Promise<{ data: T; rateLimit?: XBatchTweetsResult["rateLimit"] }> {
    const authHeader = await this.auth.resolveAuthHeader(method, url, capability, options.signal);
    const headers: Record<string, string> = { Authorization: authHeader };
    let serializedBody: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(options.body);
    }

    let res = await this.http.requestJson<T>(url, {
      method,
      headers,
      body: serializedBody,
      signal: options.signal,
    });
    if (res.status === 401 && authHeader.startsWith("Bearer ") && this.auth.canRefreshOAuth2(capability)) {
      const refreshed = await this.auth.forceRefreshOAuth2OnUnauthorized(
        authHeader.slice("Bearer ".length),
        options.signal,
      );
      headers["Authorization"] = `Bearer ${refreshed}`;
      res = await this.http.requestJson<T>(url, {
        method,
        headers,
        body: serializedBody,
        signal: options.signal,
      });
    }
    if (res.status < 200 || res.status >= 300) {
      throw classifyXHttpError(res.status, res.data, this.http.getSecrets(), res.rateLimit);
    }
    return { data: res.data, rateLimit: res.rateLimit };
  }

  async getMe(signal?: AbortSignal): Promise<XUserRecord> {
    if (this.cachedMe) return this.cachedMe;
    const { data } = await this.apiJson<{ data?: Record<string, unknown> }>(
      "GET",
      `${this.baseUrl}/2/users/me?user.fields=public_metrics,verified,verified_type`,
      "user-any",
      { signal },
    );
    if (!data?.data) {
      throw new PubKitError("api.http", "X /2/users/me response missing data object.");
    }
    this.cachedMe = normalizeUser(data.data);
    return this.cachedMe;
  }

  async resolveUsers(usernames: readonly string[], signal?: AbortSignal): Promise<XUserRecord[]> {
    const clean = [...new Set(usernames.map((u) => u.replace(/^@/, "").trim()).filter((u) => u.length > 0))];
    if (clean.length === 0) {
      throw new PubKitError("args.invalid", "At least one username is required.");
    }
    const out: XUserRecord[] = [];
    for (let i = 0; i < clean.length; i += 100) {
      const chunk = clean.slice(i, i + 100);
      const url = `${this.baseUrl}/2/users/by?usernames=${encodeURIComponent(chunk.join(","))}&user.fields=public_metrics,verified,verified_type`;
      const { data } = await this.apiJson<{ data?: Array<Record<string, unknown>> }>("GET", url, "read-any", {
        signal,
      });
      if (Array.isArray(data?.data)) {
        for (const u of data.data) out.push(normalizeUser(u));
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
        const up = await uploadXMedia(item, {
          baseUrl: this.baseUrl,
          http: this.http,
          auth: this.auth,
          classifyError: (s, d, rl) => classifyXHttpError(s, d, this.http.getSecrets(), rl),
          sleep: this.sleep,
          uploadTimeoutMs: this.uploadTimeoutMs,
          signal,
        });
        mediaIds.push(up.mediaId);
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
        ...(input.excludeReplyUserIds?.length ? { exclude_reply_user_ids: input.excludeReplyUserIds } : {}),
      };
    }
    if (input.quoteTweetId) {
      payload["quote_tweet_id"] = input.quoteTweetId;
    }
    if (input.poll) {
      payload["poll"] = {
        options: input.poll.options.map((o) => o.trim()),
        duration_minutes: input.poll.durationMinutes,
      };
    }
    if (input.replySettings) payload["reply_settings"] = input.replySettings;
    if (input.communityId) payload["community_id"] = input.communityId;
    if (input.shareWithFollowers !== undefined) payload["share_with_followers"] = input.shareWithFollowers;
    if (input.forSuperFollowersOnly !== undefined) payload["for_super_followers_only"] = input.forSuperFollowersOnly;

    const { data } = await this.apiJson<{ data?: { id: string; text: string } }>(
      "POST",
      `${this.baseUrl}/2/tweets`,
      "user-any",
      { body: payload, signal },
    );

    if (!data?.data?.id) {
      throw new PubKitError("api.http", "X POST /2/tweets response missing data.id.");
    }

    this.logger?.info("x.post.created", "Created X post", { id: data.data.id, media_count: mediaIds.length });
    return normalizeTweet(
      {
        id: data.data.id,
        text: data.data.text ?? check.normalizedText ?? "",
        created_at: new Date(this.now()).toISOString(),
        ...(input.replyToId ? { referenced_tweets: [{ type: "replied_to", id: input.replyToId }] } : {}),
      },
      undefined,
      this.credentials.account?.username,
    );
  }

  async thread(
    items: readonly XPostInput[],
    options: XThreadOptions = {},
  ): Promise<ThreadReceipt<XPostRecord>> {
    const preflight = this.validateThread(items, { checkFiles: true });
    if (!preflight.valid) {
      const errors = preflight.results.flatMap((r, idx) =>
        r.issues.filter((i) => i.severity === "error").map((i) => `[item ${idx}] ${i.message}`),
      );
      throw new PubKitError(
        "validation.failed",
        `X thread validation failed before posting item 0: ${errors.join("; ")}`,
        { details: { results: preflight.results } },
      );
    }

    const delayMs = options.delayMs ?? 1_000;
    const completed: ThreadReceipt<XPostRecord>["completed"] = [];
    let parentId: string | undefined = items[0]!.replyToId;

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const effective: XPostInput = parentId ? { ...item, replyToId: parentId } : item;
      try {
        if (i > 0 && delayMs > 0) {
          await this.sleep(delayMs, options.signal);
        }
        const created = await this.post(effective, options.signal);
        completed.push({ index: i, result: created });
        parentId = created.id;
      } catch (err) {
        const pkErr = err instanceof PubKitError ? err : new PubKitError("api.http", String(err));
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

  async delete(id: string, signal?: AbortSignal): Promise<{ id: string; deleted: boolean }> {
    const cleanId = id.trim();
    if (!/^\d+$/.test(cleanId)) {
      throw new PubKitError("args.invalid", `Invalid X tweet ID: "${id}"`);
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

    // Partition <30d vs >=30d IDs BEFORE chunking so one old tweet never suppresses private metrics
    // for up to 99 recent tweets in the same batch (fixes #10).
    const batches: Array<{ ids: string[]; requestPrivate: boolean }> = [];
    if (options.includePrivateMetrics) {
      const nowMs = this.now();
      const recentIds: string[] = [];
      const olderIds: string[] = [];
      for (const id of clean) {
        const ts = options.tweetCreatedAtById?.get(id);
        const ms = ts ? Date.parse(ts) : (deriveXSnowflakeTimestampMs(id) ?? NaN);
        if (!Number.isFinite(ms) || nowMs - ms < THIRTY_DAYS_MS) {
          recentIds.push(id);
        } else {
          olderIds.push(id);
        }
      }
      for (let i = 0; i < recentIds.length; i += 100) {
        batches.push({ ids: recentIds.slice(i, i + 100), requestPrivate: true });
      }
      for (let i = 0; i < olderIds.length; i += 100) {
        batches.push({ ids: olderIds.slice(i, i + 100), requestPrivate: false });
      }
    } else {
      for (let i = 0; i < clean.length; i += 100) {
        batches.push({ ids: clean.slice(i, i + 100), requestPrivate: false });
      }
    }

    for (const { ids: chunk, requestPrivate } of batches) {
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

  private async paginateTweets(params: {
    endpoint: string;
    capability: XAuthCapability;
    tokenParam: "pagination_token" | "next_token";
    minPageSize: number;
    maxPages: number;
    maxItems: number;
    cursor?: string;
    baseQuery: Record<string, string>;
    includeMedia?: boolean;
    includeTypes?: Set<string> | null;
    usernameHint?: string;
    signal?: AbortSignal;
  }): Promise<XActivityResult> {
    const items: XPostRecord[] = [];
    const errors: XPartialApiError[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined = params.cursor;
    let pagesFetched = 0;
    let newestId: string | null = null;
    let lastRateLimit: XActivityResult["rateLimit"];
    let hasMore = false;

    while (pagesFetched < params.maxPages && items.length < params.maxItems) {
      const remaining = params.maxItems - items.length;
      const pageSize = Math.max(params.minPageSize, Math.min(100, remaining));
      const sp = new URLSearchParams({
        ...params.baseQuery,
        max_results: String(pageSize),
      });
      if (params.includeMedia) {
        sp.set("expansions", "attachments.media_keys");
        sp.set("media.fields", MEDIA_FIELDS);
      }
      if (cursor) sp.set(params.tokenParam, cursor);

      const { data, rateLimit } = await this.apiJson<Record<string, unknown>>(
        "GET",
        `${params.endpoint}?${sp.toString()}`,
        params.capability,
        { signal: params.signal },
      );
      pagesFetched += 1;
      lastRateLimit = rateLimit;
      errors.push(...parsePartialErrors(data));

      const mediaMap = parseMediaIncludes(data);
      const rawItems = Array.isArray(data["data"]) ? (data["data"] as Array<Record<string, unknown>>) : [];
      const meta = data["meta"] as Record<string, unknown> | undefined;
      if (pagesFetched === 1 && typeof meta?.["newest_id"] === "string") {
        newestId = meta["newest_id"];
      }

      // Preserve every already-billed tweet returned on this page (never silently discard billed tweets, P14).
      for (const raw of rawItems) {
        const rec = normalizeTweet(raw, mediaMap, params.usernameHint);
        if (seen.has(rec.id)) continue;
        seen.add(rec.id);
        if (params.includeTypes && !params.includeTypes.has(rec.kind)) continue;
        items.push(rec);
      }

      const nextToken = typeof meta?.["next_token"] === "string" ? meta["next_token"] : undefined;
      if (!nextToken || rawItems.length === 0) {
        cursor = undefined;
        hasMore = false;
        break;
      }
      cursor = nextToken;
      hasMore = true;
    }

    return {
      items,
      errors,
      newestId: newestId ?? items[0]?.id ?? null,
      nextCursor: cursor ?? null,
      hasMore,
      pagesFetched,
      rateLimit: lastRateLimit,
    };
  }

  /**
   * Fetches user timeline WITHOUT passing `exclude` so the 3,200 history cap and
   * own self-replies stay intact, classifying post/reply/quote/repost client-side.
   */
  async getActivity(options: XActivityOptions = {}): Promise<XActivityResult> {
    const userId = await this.resolveTargetUserId(options.userId, options.signal);
    const fields = options.includePrivateMetrics
      ? [...BASE_TWEET_FIELDS, "non_public_metrics", "organic_metrics"]
      : BASE_TWEET_FIELDS;
    const baseQuery: Record<string, string> = { "tweet.fields": fields.join(",") };

    if (options.sinceId) {
      baseQuery["since_id"] = options.sinceId;
    } else if (options.sinceTime) {
      baseQuery["start_time"] = requireTimestamp(options.sinceTime, "sinceTime")!;
    }
    if (options.untilTime) {
      baseQuery["end_time"] = requireTimestamp(options.untilTime, "untilTime")!;
    }

    return this.paginateTweets({
      endpoint: `${this.baseUrl}/2/users/${encodeURIComponent(userId)}/tweets`,
      capability: options.includePrivateMetrics ? "user-any" : "read-any",
      tokenParam: "pagination_token",
      minPageSize: 5,
      maxPages: options.maxPages ?? 5,
      maxItems: options.maxItems ?? 100,
      cursor: options.cursor,
      baseQuery,
      includeMedia: options.includeMedia,
      includeTypes: options.includeTypes ? new Set(options.includeTypes) : null,
      usernameHint: this.credentials.account?.username,
      signal: options.signal,
    });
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
    const baseQuery: Record<string, string> = {
      query: check.normalizedText!,
      "tweet.fields": BASE_TWEET_FIELDS.join(","),
    };
    if (options.sortOrder) baseQuery["sort_order"] = options.sortOrder;
    if (options.sinceId) {
      baseQuery["since_id"] = options.sinceId;
    } else if (options.sinceTime) {
      baseQuery["start_time"] = requireTimestamp(options.sinceTime, "sinceTime")!;
    }
    if (options.untilTime) {
      baseQuery["end_time"] = requireTimestamp(options.untilTime, "untilTime")!;
    }

    return this.paginateTweets({
      endpoint: `${this.baseUrl}${endpoint}`,
      // Full-archive search requires App-Only Bearer when available (P20).
      capability: options.archive ? "app-or-read-any" : "read-any",
      tokenParam: "next_token",
      minPageSize: 10,
      maxPages: options.maxPages ?? 3,
      maxItems: options.maxItems ?? 50,
      cursor: options.cursor,
      baseQuery,
      includeMedia: options.includeMedia,
      signal: options.signal,
    });
  }

  async getListTweets(
    listId: string,
    options: { maxPages?: number; maxItems?: number; cursor?: string; includeMedia?: boolean; signal?: AbortSignal } = {},
  ): Promise<XActivityResult> {
    const cleanId = listId.trim();
    if (!/^\d+$/.test(cleanId)) {
      throw new PubKitError("args.invalid", `Invalid X list ID: "${listId}"`);
    }
    return this.paginateTweets({
      endpoint: `${this.baseUrl}/2/lists/${encodeURIComponent(cleanId)}/tweets`,
      capability: "read-any",
      tokenParam: "pagination_token",
      minPageSize: 1,
      maxPages: options.maxPages ?? 3,
      maxItems: options.maxItems ?? 100,
      cursor: options.cursor,
      baseQuery: { "tweet.fields": BASE_TWEET_FIELDS.join(",") },
      includeMedia: options.includeMedia,
      signal: options.signal,
    });
  }

  async getBookmarks(
    options: { userId?: string; maxPages?: number; maxItems?: number; cursor?: string; signal?: AbortSignal } = {},
  ): Promise<XActivityResult> {
    const userId = await this.resolveTargetUserId(options.userId, options.signal);
    return this.paginateTweets({
      endpoint: `${this.baseUrl}/2/users/${encodeURIComponent(userId)}/bookmarks`,
      capability: "oauth2-only",
      tokenParam: "pagination_token",
      minPageSize: 1,
      maxPages: options.maxPages ?? 3,
      maxItems: options.maxItems ?? 100,
      cursor: options.cursor,
      baseQuery: { "tweet.fields": BASE_TWEET_FIELDS.join(",") },
      signal: options.signal,
    });
  }

  /**
   * Git-friendly, gap-free oldest-to-newest local sync using shared `runArchiveSync`.
   * Uses selective `attachments.media_keys` expansion ONLY for tweets that actually have media
   * when media downloads are active (avoiding unnecessary PPU expansion charges).
   */
  async sync(storageInput: StorageLayout, options: XSyncOptions = {}): Promise<XSyncResult> {
    const userId = await this.resolveTargetUserId(options.userId, options.signal);
    const fullSync = options.fullSync ?? false;
    const refreshExisting = options.refreshExisting ?? false;

    const hydratedMediaByTweetId = new Map<string, XMediaRecord[]>();
    const failedMediaHydrationIds = new Set<string>();

    return runArchiveSync<XPostRecord>({
      platform: "x",
      accountId: userId,
      storageInput,
      fullSync,
      refreshExisting,
      downloadMedia: options.downloadMedia,
      now: this.now,
      signal: options.signal,
      fetchItems: async ({ existingState, wantMedia }) => {
        const useDelta = !fullSync && !refreshExisting && !options.sinceId && !options.sinceTime && !options.cursor;
        const activity = await this.getActivity({
          userId,
          sinceId: options.sinceId ?? (useDelta ? (existingState?.newestId ?? undefined) : undefined),
          sinceTime: options.sinceTime,
          untilTime: options.untilTime,
          cursor: options.cursor,
          maxPages: options.maxPages ?? (fullSync ? 32 : 10),
          maxItems: options.maxItems ?? (fullSync ? 3_200 : 200),
          includeMedia: false,
          includePrivateMetrics: options.includePrivateMetrics,
          signal: options.signal,
        });

        // Selective media expansion ONLY for tweets with media_keys when media download is enabled (K1 fix).
        if (wantMedia) {
          const mediaTweets = activity.items.filter(
            (t) => (t.mediaKeys?.length ?? 0) > 0 && (refreshExisting || !existingState?.knownIds.includes(t.id)),
          );
          const mediaTweetIds = mediaTweets.map((t) => t.id);

          if (mediaTweetIds.length > 0) {
            const mediaKeyToTweetIds = new Map<string, string[]>();
            const expectedMediaKeysByTweetId = new Map<string, string[]>();
            for (const t of mediaTweets) {
              const keys = t.mediaKeys ?? [];
              expectedMediaKeysByTweetId.set(t.id, keys);
              for (const mk of keys) {
                const list = mediaKeyToTweetIds.get(mk) ?? [];
                list.push(t.id);
                mediaKeyToTweetIds.set(mk, list);
              }
            }

            const mediaBatch = await this.getTweets(mediaTweetIds, {
              includeMedia: true,
              signal: options.signal,
            });
            for (const mt of mediaBatch.items) {
              if (mt.media) hydratedMediaByTweetId.set(mt.id, mt.media);
              const expectedKeys = expectedMediaKeysByTweetId.get(mt.id) ?? [];
              const returnedKeys = new Set((mt.media ?? []).map((m) => m.mediaKey));
              if (expectedKeys.some((mk) => !returnedKeys.has(mk))) {
                failedMediaHydrationIds.add(mt.id);
              }
            }
            // Track tweets whose media hydration failed or was omitted (P15 + #16 media_key errors).
            const returnedSet = new Set(mediaBatch.items.map((m) => m.id));
            for (const err of mediaBatch.errors) {
              if (err.resourceId) {
                failedMediaHydrationIds.add(err.resourceId);
                for (const ownerTweetId of mediaKeyToTweetIds.get(err.resourceId) ?? []) {
                  failedMediaHydrationIds.add(ownerTweetId);
                }
              }
            }
            for (const reqId of mediaTweetIds) {
              if (!returnedSet.has(reqId)) failedMediaHydrationIds.add(reqId);
            }
          }
        }

        const boundedWindow = Boolean(
          options.sinceId || options.sinceTime || options.untilTime || options.cursor,
        );

        return {
          items: activity.items,
          pagesFetched: activity.pagesFetched,
          hasMore: activity.hasMore,
          nextCursor: activity.nextCursor,
          boundedWindow,
        };
      },
      getId: (t) => t.id,
      getCreatedAt: (t) => t.createdAt,
      prepareItem: async ({ item, existingPost, existingMeta, layout, wantMedia }) => {
        const existingMedia = (existingMeta?.["media"] ?? existingPost?.["media"]) as
          | Record<string, unknown>[]
          | undefined;
        const itemErrors: SyncItemError[] = [];

        if (failedMediaHydrationIds.has(item.id)) {
          itemErrors.push({
            id: item.id,
            stage: "media",
            code: "api.http",
            message: `Selective media expansion failed or omitted tweet ${item.id}.`,
          });
        }

        let media: XMediaRecord[] | undefined = hydratedMediaByTweetId.get(item.id) ?? item.media;
        let mediaDownloaded = 0;
        let mediaSkipped = 0;
        let mediaUnavailable = 0;

        if (wantMedia && media && media.length > 0) {
          const archived = await archiveMediaList({
            postId: item.id,
            createdAt: item.createdAt,
            items: media as unknown as Record<string, unknown>[],
            existingItems: existingMedia,
            layout,
            http: this.http,
            getDescriptor: (raw) => {
              const m = raw as unknown as XMediaRecord;
              const picked = pickDownloadUrlAndExt(m);
              return {
                id: m.mediaKey,
                kind: picked?.kind ?? (m.type === "photo" ? "image" : "video"),
                ext: picked?.ext ?? (m.type === "photo" ? "jpg" : "mp4"),
                downloadUrl: picked?.url,
              };
            },
            signal: options.signal,
          });
          media = archived.media as unknown as XMediaRecord[];
          mediaDownloaded = archived.downloaded;
          mediaSkipped = archived.skipped;
          mediaUnavailable = archived.unavailable;
          itemErrors.push(...archived.errors);
        } else if (!media && existingMedia) {
          // Preserve previously archived media metadata when re-syncing without media dirs (S6).
          media = existingMedia as unknown as XMediaRecord[];
        }

        // Preserve unrecoverable >30d private/organic metrics if missing on refresh (S6).
        const prevMetaSource = existingMeta ?? existingPost;
        const publicMetrics = item.publicMetrics ?? (prevMetaSource?.["publicMetrics"] as XPostRecord["publicMetrics"]);
        const nonPublicMetrics =
          item.nonPublicMetrics ?? (prevMetaSource?.["nonPublicMetrics"] as XPostRecord["nonPublicMetrics"]);
        const organicMetrics =
          item.organicMetrics ?? (prevMetaSource?.["organicMetrics"] as XPostRecord["organicMetrics"]);

        const fullPost: XPostRecord = {
          ...item,
          ...(media ? { media } : {}),
          ...(publicMetrics ? { publicMetrics } : {}),
          ...(nonPublicMetrics ? { nonPublicMetrics } : {}),
          ...(organicMetrics ? { organicMetrics } : {}),
        };

        if (layout.metadataDir) {
          const { publicMetrics: pm, nonPublicMetrics: npm, organicMetrics: om, media: md, ...corePost } = fullPost;
          return {
            postObject: corePost as Record<string, unknown>,
            metaObject: {
              id: fullPost.id,
              ...(pm ? { publicMetrics: pm } : {}),
              ...(npm ? { nonPublicMetrics: npm } : {}),
              ...(om ? { organicMetrics: om } : {}),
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
    options: XRefreshMetricsOptions = {},
  ): Promise<XRefreshMetricsResult> {
    const layout = resolveStorageLayout(storageInput);
    const existingState = await readSyncState(layout.stateFile, {
      platform: "x",
      accountId: this.credentials.account?.userId,
    });
    const rawIds = options.ids && options.ids.length > 0 ? options.ids : (existingState?.knownIds ?? []);
    if (rawIds.length === 0) {
      return { checked: 0, updated: 0, unchanged: 0, notFoundIds: [], errors: [] };
    }

    // Filter by `--recent-days` BEFORE calling X API to prevent unnecessary PPU billing (P7).
    const targetIds = filterRecentIdsBeforeFetch(
      rawIds,
      options.recentDays,
      this.now(),
      existingState?.knownTimestamps,
      deriveXSnowflakeTimestampMs,
    );
    if (targetIds.length === 0) {
      return { checked: 0, updated: 0, unchanged: 0, notFoundIds: [], errors: [] };
    }

    const createdAtMap = new Map<string, string | null>();
    if (existingState?.knownTimestamps) {
      for (const [k, v] of Object.entries(existingState.knownTimestamps)) {
        createdAtMap.set(k, v);
      }
    }

    const cutoffMs = options.recentDays !== undefined ? this.now() - options.recentDays * 24 * 60 * 60 * 1000 : null;
    const allNotFoundIds: string[] = [];
    const allErrors: XPartialApiError[] = [];
    let checked = 0;
    let updated = 0;
    let unchanged = 0;

    // Persist each 100-ID chunk immediately so a late batch error never discards earlier billed chunks.
    for (let i = 0; i < targetIds.length; i += 100) {
      const chunkIds = targetIds.slice(i, i + 100);
      const batch = await this.getTweets(chunkIds, {
        includePrivateMetrics: options.includePrivateMetrics ?? true,
        tweetCreatedAtById: createdAtMap,
        signal: options.signal,
      });

      const byId = new Map(batch.items.map((t) => [t.id, t]));
      for (const id of chunkIds) {
        if (!byId.has(id)) allNotFoundIds.push(id);
      }
      allErrors.push(...batch.errors);

      for (const fresh of batch.items) {
        if (cutoffMs !== null && fresh.createdAt) {
          const ms = Date.parse(fresh.createdAt);
          if (Number.isFinite(ms) && ms < cutoffMs) continue;
        }
        checked += 1;

        const patch: Record<string, unknown> = {
          ...(fresh.publicMetrics ? { publicMetrics: fresh.publicMetrics } : {}),
          ...(fresh.nonPublicMetrics ? { nonPublicMetrics: fresh.nonPublicMetrics } : {}),
          ...(fresh.organicMetrics ? { organicMetrics: fresh.organicMetrics } : {}),
        };

        const wrote = await persistRefreshedMetrics({
          layout,
          id: fresh.id,
          createdAt: fresh.createdAt,
          metaPatch: { id: fresh.id, ...patch },
          inlinePatch: patch,
          fallbackInlineBase: fresh as unknown as Record<string, unknown>,
        });
        if (wrote) updated += 1;
        else unchanged += 1;
      }
    }

    return { checked, updated, unchanged, notFoundIds: allNotFoundIds, errors: allErrors };
  }
}

export function createXClient(options: XClientOptions): XClient {
  return new XClient(options);
}
