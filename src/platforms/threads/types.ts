/**
 * Public TypeScript types for the PubKit Meta Threads API adapter.
 */

import type {
  DiagnosticLogger,
  FetchLike,
  RateLimitInfo,
  SessionStore,
  SyncState,
  ThreadsCredentials,
} from "../../core/index.ts";

export type ThreadsMediaType = "TEXT" | "IMAGE" | "VIDEO" | "CAROUSEL";
export type ThreadsReplyControl = "everyone" | "accounts_you_follow" | "mentioned_only" | "parent_post_author_only" | "followers_only";

export interface ThreadsStylingRange {
  offset: number;
  length: number;
  stylingInfo: Array<"bold" | "italic" | "highlight" | "underline" | "strikethrough">;
}

export interface ThreadsTextAttachment {
  plaintext: string;
  linkAttachmentUrl?: string;
  textWithStylingInfo?: ThreadsStylingRange[];
}

export interface ThreadsPollAttachment {
  optionA: string;
  optionB: string;
  optionC?: string;
  optionD?: string;
}

export interface ThreadsTextEntity {
  entityType: "SPOILER";
  offset: number;
  length: number;
}

export interface ThreadsCarouselItemInput {
  mediaType: "IMAGE" | "VIDEO";
  imageUrl?: string;
  videoUrl?: string;
  altText?: string;
  isSpoilerMedia?: boolean;
}

export interface ThreadsPostInput {
  text?: string;
  mediaType?: ThreadsMediaType;
  imageUrl?: string;
  videoUrl?: string;
  altText?: string;
  isSpoilerMedia?: boolean;
  linkAttachment?: string;
  topicTag?: string;
  replyToId?: string;
  quotePostId?: string;
  replyControl?: ThreadsReplyControl;
  textAttachment?: ThreadsTextAttachment;
  pollAttachment?: ThreadsPollAttachment;
  textEntities?: ThreadsTextEntity[];
  carouselItems?: ThreadsCarouselItemInput[];
  isGhostPost?: boolean;
  isMadeWithAi?: boolean;
  /** Use Meta's 1-step `auto_publish_text=true` shortcut for plain TEXT posts (default: true). */
  autoPublishText?: boolean;
}

export interface ThreadsMediaRecord {
  id: string;
  kind: "image" | "video";
  /** Signed URL stripped of volatile query parameters for Git-stable Canonical JSON. */
  canonicalUrl?: string;
  /** Volatile download URL returned during fetch (omitted from persisted post JSON). */
  downloadUrl?: string;
  altText?: string;
  localPath?: string;
  sha256?: string;
  bytes?: number;
}

export interface ThreadsMetrics {
  views: number | null;
  likes: number | null;
  replies: number | null;
  reposts: number | null;
  quotes: number | null;
  shares: number | null;
  /** Threads Insights API never exposes `saves`; always explicitly `null`. */
  saves: null;
}

export interface ThreadsPostRecord {
  id: string;
  mediaType: string;
  mediaProductType?: string;
  permalink?: string;
  username?: string;
  text?: string;
  timestamp: string | null;
  isQuotePost?: boolean;
  isReply?: boolean;
  isReplyOwnedByMe?: boolean;
  isGhostPost?: boolean;
  topicTag?: string;
  altText?: string;
  rootPostId?: string;
  repliedToId?: string;
  media?: ThreadsMediaRecord[];
  metrics?: ThreadsMetrics;
}

export interface ThreadsProfile {
  id: string;
  username: string;
  name?: string;
  biography?: string;
  profilePictureUrl?: string;
  followerCount?: number;
  isVerified?: boolean;
}

export interface ThreadsQuotaSnapshot {
  quotaUsage?: number;
  quotaTotal?: number;
  quotaDuration?: number;
  replyQuotaUsage?: number;
  replyQuotaTotal?: number;
  deleteQuotaUsage?: number;
  deleteQuotaTotal?: number;
}

export interface ThreadsFeedResult {
  items: ThreadsPostRecord[];
  nextCursor: string | null;
  hasMore: boolean;
  pagesFetched: number;
  rateLimit?: RateLimitInfo;
}

export interface ThreadsActivityOptions {
  includeReplies?: boolean;
  includeGhostPosts?: boolean;
  since?: string;
  until?: string;
  maxPages?: number;
  maxItems?: number;
  signal?: AbortSignal;
}

export interface ThreadsSyncOptions extends ThreadsActivityOptions {
  fullSync?: boolean;
  refreshExisting?: boolean;
  downloadMedia?: boolean;
  hydrateMetrics?: boolean;
}

export interface ThreadsSyncResult {
  postsDir: string;
  stateFile: string;
  pagesFetched: number;
  discovered: number;
  written: number;
  unchanged: number;
  skippedKnown: number;
  mediaDownloaded: number;
  mediaSkipped: number;
  state: SyncState;
}

export interface ThreadsRefreshMetricsOptions {
  ids?: string[];
  recentDays?: number;
  signal?: AbortSignal;
}

export interface ThreadsRefreshMetricsResult {
  checked: number;
  updated: number;
  unchanged: number;
  failedIds: string[];
}

export interface ThreadsThreadOptions {
  delayMs?: number;
  signal?: AbortSignal;
}

export interface ThreadsSearchOptions {
  searchType?: "TOP" | "RECENT";
  searchMode?: "KEYWORD" | "TAG";
  mediaType?: "TEXT" | "IMAGE" | "VIDEO";
  since?: string;
  until?: string;
  maxPages?: number;
  maxItems?: number;
  signal?: AbortSignal;
}

export interface ThreadsClientOptions {
  credentials: ThreadsCredentials;
  baseUrl?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  sessionStore?: SessionStore;
  logger?: DiagnosticLogger;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}
