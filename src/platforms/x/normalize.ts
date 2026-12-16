/**
 * Pure X API v2 normalizers, Snowflake timestamp decoder, and HTTP error classifier.
 */

import { PubKitError } from "../../core/errors.ts";
import { redactString } from "../../core/redact.ts";
import { normalizeUtcTimestamp, sliceCodePoints, unescapeBasicHtmlEntities } from "../../core/text.ts";
import type { RateLimitInfo } from "../../core/types.ts";
import { normalizeXMediaObject } from "./media.ts";
import type {
  XMediaRecord,
  XNonPublicMetrics,
  XOrganicMetrics,
  XPartialApiError,
  XPostKind,
  XPostRecord,
  XPublicMetrics,
  XReferencedTweet,
  XUrlEntity,
  XUserRecord,
} from "./types.ts";

// X Snowflake epoch (2010-11-04T01:42:54.657Z)
const X_SNOWFLAKE_EPOCH_MS = 1288834974657n;

/**
 * Decodes creation timestamp (ms since Unix epoch) from an X numeric Snowflake ID.
 * Returns null if the ID is not a valid Snowflake (> 2^22).
 */
export function deriveXSnowflakeTimestampMs(id: string): number | null {
  if (!/^\d{10,20}$/.test(id)) return null;
  try {
    const ms = Number((BigInt(id) >> 22n) + X_SNOWFLAKE_EPOCH_MS);
    return Number.isFinite(ms) && ms > 1288834974657 ? ms : null;
  } catch {
    return null;
  }
}

export function classifyTweetKind(refs?: XReferencedTweet[]): XPostKind {
  if (!refs || refs.length === 0) return "post";
  if (refs.some((r) => r.type === "retweeted")) return "repost";
  if (refs.some((r) => r.type === "replied_to")) return "reply";
  if (refs.some((r) => r.type === "quoted")) return "quote";
  return "post";
}

export function normalizeTweet(
  raw: Record<string, unknown>,
  mediaByKey?: ReadonlyMap<string, XMediaRecord>,
  usernameHint?: string,
): XPostRecord {
  const id = String(raw["id"] ?? "");
  const noteTweet = raw["note_tweet"] as Record<string, unknown> | undefined;
  const usingNoteTweet = typeof noteTweet?.["text"] === "string";
  const rawText = usingNoteTweet
    ? (noteTweet!["text"] as string)
    : typeof raw["text"] === "string"
      ? raw["text"]
      : "";

  // Only pair note_tweet.entities with note_tweet.text (never slice note_tweet.text with truncated raw.entities).
  const entities = (usingNoteTweet ? noteTweet?.["entities"] : raw["entities"]) as
    | Record<string, unknown>
    | undefined;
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

export function parseMediaIncludes(payload: Record<string, unknown>): Map<string, XMediaRecord> {
  const map = new Map<string, XMediaRecord>();
  const includes = payload["includes"] as Record<string, unknown> | undefined;
  if (!Array.isArray(includes?.["media"])) return map;
  for (const raw of includes["media"] as Array<Record<string, unknown>>) {
    const rec = normalizeXMediaObject(raw);
    if (rec.mediaKey) map.set(rec.mediaKey, rec);
  }
  return map;
}

export function parsePartialErrors(payload: Record<string, unknown>): XPartialApiError[] {
  if (!Array.isArray(payload["errors"])) return [];
  return (payload["errors"] as Array<Record<string, unknown>>).map((e) => ({
    ...(typeof e["resource_id"] === "string" ? { resourceId: e["resource_id"] } : {}),
    ...(typeof e["resource_type"] === "string" ? { resourceType: e["resource_type"] } : {}),
    ...(typeof e["title"] === "string" ? { title: e["title"] } : {}),
    ...(typeof e["detail"] === "string" ? { detail: e["detail"] } : {}),
    ...(typeof e["type"] === "string" ? { type: e["type"] } : {}),
  }));
}

export function classifyXHttpError(
  status: number,
  body: unknown,
  secrets: readonly string[],
  rateLimit?: RateLimitInfo,
): PubKitError {
  const obj = body && typeof body === "object" ? (body as Record<string, unknown>) : undefined;
  const rawDetail =
    typeof obj?.["detail"] === "string"
      ? obj["detail"]
      : typeof obj?.["title"] === "string"
        ? obj["title"]
        : `HTTP ${status}`;
  const detail = redactString(rawDetail, secrets);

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
      (lower.includes("not allowed") && !lower.includes("duplicate"))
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

export function normalizeUser(raw: Record<string, unknown>): XUserRecord {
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
