/**
 * Public TypeScript types for the PubKit Meta Instagram Graph API adapter
 * (`instagram-login` on `graph.instagram.com` vs `facebook-login` on `graph.facebook.com`).
 */

import type {
  DiagnosticLogger,
  FetchLike,
  InstagramAuthMode,
  InstagramCredentials,
  RateLimitInfo,
  SessionStore,
  SyncState,
} from "../../core/index.ts";

export type InstagramPostKind = "photo" | "carousel" | "reel" | "trial-reel" | "story";
export type InstagramTrialGraduationStrategy = "MANUAL" | "SS_PERFORMANCE";
export type InstagramHashtagPolicy = "warn-5" | "strict-5" | "legacy-30";

export interface InstagramMediaDimensions {
  width: number;
  height: number;
  durationSec?: number;
  bytes?: number;
  colorSpace?: string;
}

export interface InstagramCarouselItemInput {
  mediaType: "IMAGE" | "VIDEO";
  imageUrl?: string;
  videoUrl?: string;
  /** Local binary video path for `facebook-login` resumable upload (`rupload.facebook.com`). */
  videoPath?: string;
  altText?: string;
  dimensions?: InstagramMediaDimensions;
}

export interface InstagramPostInput {
  kind: InstagramPostKind;
  caption?: string;
  imageUrl?: string;
  videoUrl?: string;
  /** Local binary video path for `facebook-login` resumable upload (`rupload.facebook.com`). */
  videoPath?: string;
  coverUrl?: string;
  thumbOffsetMs?: number;
  shareToFeed?: boolean;
  altText?: string;
  dimensions?: InstagramMediaDimensions;
  carouselItems?: InstagramCarouselItemInput[];
  /** Trial Reels strategy (`trial_params: { graduation_strategy }`). */
  trialGraduationStrategy?: InstagramTrialGraduationStrategy;
  /** Optional first self-comment posted automatically after publish replication delay. */
  firstComment?: string;
  firstCommentDelayMs?: number;
  locationId?: string;
  collaborators?: string[];
  userTags?: Array<{ username: string; x: number; y: number }>;
}

export interface InstagramMediaRecord {
  id: string;
  kind: "image" | "video";
  /** Signed URL stripped of volatile query parameters for Git-stable Canonical JSON. */
  canonicalUrl?: string;
  /** Volatile expiring signed download URL (stripped before persisting to disk). */
  downloadUrl?: string;
  /** Populated when Instagram omits `media_url` (e.g., licensed-audio Reels). */
  mediaUnavailableReason?: string;
  localPath?: string;
  sha256?: string;
  bytes?: number;
}

/**
 * Post-April 21, 2025 unified Instagram Insights schema (uses `views`; retired `impressions`/`plays` omitted).
 */
export interface InstagramMetrics {
  views: number | null;
  reach: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  saved: number | null;
  totalInteractions: number | null;
}

export interface InstagramPostRecord {
  id: string;
  mediaType: string;
  mediaProductType?: string;
  permalink?: string;
  username?: string;
  caption?: string;
  timestamp: string | null;
  likeCount?: number;
  commentsCount?: number;
  isStory?: boolean;
  media?: InstagramMediaRecord[];
  metrics?: InstagramMetrics;
  firstCommentId?: string;
}

export interface InstagramCommentRecord {
  id: string;
  text: string;
  username?: string;
  timestamp: string | null;
  hidden?: boolean;
  likeCount?: number;
}

export interface InstagramQuotaSnapshot {
  quotaUsage?: number;
  quotaTotal?: number;
  quotaDuration?: number;
  rateLimit?: RateLimitInfo;
}

export interface InstagramFeedResult {
  items: InstagramPostRecord[];
  nextCursor: string | null;
  hasMore: boolean;
  pagesFetched: number;
  rateLimit?: RateLimitInfo;
}

export interface InstagramActivityOptions {
  includeStories?: boolean;
  maxPages?: number;
  maxItems?: number;
  signal?: AbortSignal;
}

export interface InstagramSyncOptions extends InstagramActivityOptions {
  fullSync?: boolean;
  refreshExisting?: boolean;
  downloadMedia?: boolean;
  hydrateMetrics?: boolean;
}

export interface InstagramSyncResult {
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
  state: SyncState;
}

export interface InstagramRefreshMetricsOptions {
  ids?: string[];
  recentDays?: number;
  signal?: AbortSignal;
}

export interface InstagramRefreshMetricsResult {
  checked: number;
  updated: number;
  unchanged: number;
  failedIds: string[];
}

export interface InstagramValidateOptions {
  authMode?: InstagramAuthMode;
  hashtagPolicy?: InstagramHashtagPolicy;
  checkFiles?: boolean;
}

export interface InstagramClientOptions {
  credentials: InstagramCredentials;
  apiVersion?: string;
  graphBaseUrl?: string;
  ruploadBaseUrl?: string;
  hashtagPolicy?: InstagramHashtagPolicy;
  fetch?: FetchLike;
  timeoutMs?: number;
  sessionStore?: SessionStore;
  logger?: DiagnosticLogger;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}
