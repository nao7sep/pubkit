/**
 * Native TypeScript models for PubKit's X API v2 adapter.
 */

import type {
  BudgetCap,
  DeltaCursor,
  DiagnosticLogger,
  FetchLike,
  RateLimitInfo,
  SessionStore,
  StorageLayout,
  SyncState,
  XCredentials,
} from "../../core/index.ts";

export type XAuthMethod = "oauth1" | "oauth2" | "bearer";

export type XReplySettings = "following" | "mentionedUsers" | "verified" | "subscribers";

export type XPostKind = "post" | "reply" | "quote" | "repost";

export type XMediaCategory = "tweet_image" | "tweet_gif" | "tweet_video";

export interface XMediaInput {
  path: string;
  altText?: string;
  mediaCategory?: XMediaCategory;
}

export interface XPollInput {
  options: string[];
  durationMinutes: number;
}

export interface XPostInput {
  text: string;
  media?: XMediaInput[];
  replyToId?: string;
  excludeReplyUserIds?: string[];
  quoteTweetId?: string;
  poll?: XPollInput;
  replySettings?: XReplySettings;
  communityId?: string;
  shareWithFollowers?: boolean;
  forSuperFollowersOnly?: boolean;
  longForm?: boolean;
}

export interface XThreadOptions {
  delayMs?: number;
  signal?: AbortSignal;
}

export interface XPublicMetrics {
  retweetCount: number;
  replyCount: number;
  likeCount: number;
  quoteCount: number;
  bookmarkCount: number;
  impressionCount: number;
}

export interface XNonPublicMetrics {
  impressionCount?: number;
  engagements?: number;
  urlLinkClicks?: number;
  userProfileClicks?: number;
}

export interface XOrganicMetrics {
  impressionCount?: number;
  likeCount?: number;
  replyCount?: number;
  retweetCount?: number;
  urlLinkClicks?: number;
  userProfileClicks?: number;
}

export interface XUrlEntity {
  start: number;
  end: number;
  slice: string;
  url: string;
  expandedUrl?: string;
  displayUrl?: string;
  mediaKey?: string;
}

export interface XReferencedTweet {
  type: "replied_to" | "quoted" | "retweeted";
  id: string;
}

export interface XMediaRecord {
  mediaKey: string;
  type: "photo" | "video" | "animated_gif" | (string & {});
  url?: string;
  previewImageUrl?: string;
  altText?: string;
  width?: number;
  height?: number;
  durationMs?: number;
  bestVideoUrl?: string;
  localPath?: string;
  sha256?: string;
  bytes?: number;
  mimeType?: string;
}

export interface XPostRecord {
  id: string;
  text: string;
  rawText: string;
  url?: string;
  createdAt: string | null;
  authorId?: string;
  conversationId?: string;
  inReplyToUserId?: string;
  kind: XPostKind;
  referencedTweets?: XReferencedTweet[];
  mediaKeys?: string[];
  media?: XMediaRecord[];
  urls?: XUrlEntity[];
  publicMetrics?: XPublicMetrics;
  nonPublicMetrics?: XNonPublicMetrics;
  organicMetrics?: XOrganicMetrics;
  replySettings?: string;
  lang?: string;
  editHistoryTweetIds?: string[];
}

export interface XPartialApiError {
  resourceId?: string;
  resourceType?: string;
  title?: string;
  detail?: string;
  type?: string;
}

export interface XBatchTweetsResult {
  items: XPostRecord[];
  errors: XPartialApiError[];
  rateLimit?: RateLimitInfo;
}

export interface XUserRecord {
  id: string;
  username: string;
  name: string;
  verified?: boolean;
  verifiedType?: string;
  publicMetrics?: {
    followersCount: number;
    followingCount: number;
    tweetCount: number;
    listedCount: number;
    likeCount?: number;
    mediaCount?: number;
  };
}

export interface XActivityOptions extends DeltaCursor, BudgetCap {
  userId?: string;
  includeTypes?: XPostKind[];
  includeMedia?: boolean;
  includePrivateMetrics?: boolean;
  signal?: AbortSignal;
}

export interface XActivityResult {
  items: XPostRecord[];
  newestId: string | null;
  nextCursor: string | null;
  hasMore: boolean;
  pagesFetched: number;
  rateLimit?: RateLimitInfo;
}

export interface XSearchOptions extends DeltaCursor, BudgetCap {
  archive?: boolean;
  sortOrder?: "recency" | "relevancy";
  includeMedia?: boolean;
  signal?: AbortSignal;
}

export interface XSyncOptions extends BudgetCap {
  userId?: string;
  fullSync?: boolean;
  refreshExisting?: boolean;
  downloadMedia?: boolean;
  includePrivateMetrics?: boolean;
  signal?: AbortSignal;
}

export interface XSyncResult {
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

export interface XRefreshMetricsOptions {
  ids?: string[];
  recentDays?: number;
  includePrivateMetrics?: boolean;
  signal?: AbortSignal;
}

export interface XRefreshMetricsResult {
  checked: number;
  updated: number;
  unchanged: number;
  notFoundIds: string[];
}

export interface XClientOptions {
  credentials: XCredentials;
  baseUrl?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  sessionStore?: SessionStore;
  logger?: DiagnosticLogger;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}
