/**
 * Native TypeScript models for PubKit's Bluesky / AT Protocol adapter.
 */

import type {
  BlueskyCredentials,
  BudgetCap,
  DiagnosticLogger,
  FetchLike,
  RateLimitInfo,
  SessionStore,
  SyncState,
} from "../../core/index.ts";

export interface BlueskyStrongRef {
  uri: string;
  cid: string;
}

export interface BlueskyBlobRef {
  $type: "blob";
  ref: { $link: string };
  mimeType: string;
  size: number;
}

export type BlueskyFacetFeature =
  | { $type: "app.bsky.richtext.facet#link"; uri: string }
  | { $type: "app.bsky.richtext.facet#mention"; did: string }
  | { $type: "app.bsky.richtext.facet#tag"; tag: string };

export interface BlueskyFacet {
  index: {
    byteStart: number;
    byteEnd: number;
  };
  features: BlueskyFacetFeature[];
}

export interface BlueskyImageInput {
  path: string;
  alt: string;
  aspectRatio?: { width: number; height: number };
}

export interface BlueskyExternalCardInput {
  uri: string;
  title: string;
  description: string;
  thumbPath?: string;
}

export interface BlueskyVideoCaptionInput {
  lang: string;
  path: string;
}

export interface BlueskyVideoInput {
  path: string;
  alt?: string;
  aspectRatio?: { width: number; height: number };
  captions?: BlueskyVideoCaptionInput[];
}

export type BlueskyThreadgateAllowRule =
  | { $type: "app.bsky.feed.threadgate#mentionRule" }
  | { $type: "app.bsky.feed.threadgate#followerRule" }
  | { $type: "app.bsky.feed.threadgate#followingRule" }
  | { $type: "app.bsky.feed.threadgate#listRule"; list: string };

export interface BlueskyThreadgateInput {
  allow?: BlueskyThreadgateAllowRule[];
  hiddenReplies?: string[];
}

export interface BlueskyPostgateInput {
  disableQuotes?: boolean;
  detachedEmbeddingUris?: string[];
}

export interface BlueskyPostInput {
  text: string;
  langs?: string[];
  tags?: string[];
  labels?: string[];
  facets?: BlueskyFacet[];
  autoFacets?: boolean;
  reply?: {
    root: BlueskyStrongRef;
    parent: BlueskyStrongRef;
  };
  quote?: BlueskyStrongRef;
  images?: BlueskyImageInput[];
  video?: BlueskyVideoInput;
  external?: BlueskyExternalCardInput;
  threadgate?: BlueskyThreadgateInput;
  postgate?: BlueskyPostgateInput;
  createdAt?: string;
}

export interface BlueskyThreadOptions {
  delayMs?: number;
  signal?: AbortSignal;
}

export interface BlueskyMediaRecord {
  cid: string;
  kind: "image" | "video" | "attachment";
  mimeType: string;
  size: number;
  alt?: string;
  aspectRatio?: { width: number; height: number };
  localPath?: string;
  sha256?: string;
  bytes?: number;
}

export interface BlueskyMetrics {
  likeCount: number;
  repostCount: number;
  replyCount: number;
  quoteCount: number;
  bookmarkCount?: number;
}

export interface BlueskyPostRecord {
  uri: string;
  cid: string;
  rkey: string;
  url?: string;
  text: string;
  createdAt: string | null;
  langs?: string[];
  tags?: string[];
  facets?: BlueskyFacet[];
  reply?: {
    root: BlueskyStrongRef;
    parent: BlueskyStrongRef;
  };
  media?: BlueskyMediaRecord[];
  metrics?: BlueskyMetrics;
  rawRecord?: Record<string, unknown>;
}

export interface BlueskySearchOptions extends BudgetCap {
  sort?: "top" | "latest";
  since?: string;
  until?: string;
  author?: string;
  lang?: string;
  domain?: string;
  tags?: string[];
  cursor?: string;
  signal?: AbortSignal;
}

export interface BlueskyFeedResult {
  items: BlueskyPostRecord[];
  nextCursor: string | null;
  hasMore: boolean;
  pagesFetched: number;
  rateLimit?: RateLimitInfo;
}

export interface BlueskySyncOptions extends BudgetCap {
  collection?: string;
  fullSync?: boolean;
  refreshExisting?: boolean;
  downloadMedia?: boolean;
  hydrateMetrics?: boolean;
  signal?: AbortSignal;
}

export interface BlueskySyncResult {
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

export interface BlueskyRefreshMetricsOptions {
  uris?: string[];
  recentDays?: number;
  signal?: AbortSignal;
}

export interface BlueskyRefreshMetricsResult {
  checked: number;
  updated: number;
  unchanged: number;
  notFoundUris: string[];
}

export interface BlueskyClientOptions {
  credentials: BlueskyCredentials;
  entrywayUrl?: string;
  publicApiUrl?: string;
  videoServiceUrl?: string;
  plcDirectoryUrl?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  sessionStore?: SessionStore;
  logger?: DiagnosticLogger;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}
