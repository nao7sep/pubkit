/**
 * Shared platform-neutral types across PubKit core and platform adapters.
 */

export type PlatformId = "x" | "bluesky" | "threads" | "instagram";

export type MediaKind = "image" | "video";

export type StorageGrouping = "ym" | "flat";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface RateLimitInfo {
  limit?: number;
  remaining?: number;
  resetAt?: string;
  retryAfterMs?: number;
  window?: string;
  usagePercent?: number;
  rawHeaders?: Record<string, string>;
}

export interface BudgetCap {
  maxItems?: number;
  maxPages?: number;
}

export interface DeltaCursor {
  sinceId?: string;
  sinceTime?: string;
  untilTime?: string;
  cursor?: string;
}

export interface ValidationIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  field?: string;
}

export interface ValidationResult {
  valid: boolean;
  normalizedText?: string;
  issues: ValidationIssue[];
  metrics?: Record<string, number | string | boolean>;
  estimatedCostUsd?: number;
}

export interface ThreadItemReceipt<T> {
  index: number;
  result: T;
}

export interface ThreadReceipt<T> {
  ok: boolean;
  partial: boolean;
  completed: ThreadItemReceipt<T>[];
  failedIndex?: number;
  error?: {
    code: string;
    message: string;
    httpStatus?: number;
    rateLimit?: RateLimitInfo;
  };
}

export interface StoragePathContext {
  id: string;
  createdAt: string | null;
  scope?: string;
}

export interface MediaPathContext {
  postId: string;
  mediaId: string;
  kind: MediaKind;
  ext: string;
  createdAt: string | null;
  scope?: string;
}

export interface StorageLayout {
  /** Convenience archive root deriving `<dir>/posts`, `<dir>/meta`, `<dir>/media`, and `<dir>/sync-state.json`. */
  dir?: string;
  postsDir?: string;
  metadataDir?: string;
  stateFile?: string;
  mediaDir?: string;
  imagesDir?: string;
  videosDir?: string;
  grouping?: StorageGrouping;
}

export interface ResolvedStorageLayout {
  postsDir: string;
  metadataDir?: string;
  stateFile: string;
  mediaDir?: string;
  imagesDir?: string;
  videosDir?: string;
  grouping: StorageGrouping;
}

export const SYNC_STATE_FORMAT = "pubkit/sync-state@1";

export interface SyncState {
  format: typeof SYNC_STATE_FORMAT;
  platform: PlatformId;
  accountId: string;
  /** Optional scope discriminator (e.g. Bluesky collection NSID) so different collections never collide. */
  scope?: string;
  newestId: string | null;
  newestCreatedAt: string | null;
  lastSyncAt: string | null;
  knownIds: string[];
  /** Optional creation timestamps by ID for pre-fetch `--recent-days` / 30-day filtering without extra API calls. */
  knownTimestamps?: Record<string, string>;
}

export interface SyncItemError {
  id: string;
  stage: "media" | "metrics";
  code: string;
  message: string;
}

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface DiagnosticErrorPayload {
  name: string;
  message: string;
  code?: string;
  stack?: string;
  cause?: unknown;
}

export interface DiagnosticLogEntry {
  time: string;
  level: LogLevel;
  event: string;
  message: string;
  data?: Record<string, unknown>;
  error?: DiagnosticErrorPayload;
}

export interface DiagnosticLogger {
  addSecrets(secrets: readonly string[]): void;
  log(level: LogLevel, event: string, message: string, data?: Record<string, unknown>, err?: unknown): void;
  debug?(event: string, message: string, data?: Record<string, unknown>): void;
  info(event: string, message: string, data?: Record<string, unknown>): void;
  warn(event: string, message: string, data?: Record<string, unknown>, err?: unknown): void;
  error(event: string, message: string, data?: Record<string, unknown>, err?: unknown): void;
  flush(): Promise<void>;
}
