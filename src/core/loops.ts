/**
 * Internal shared pagination, media-status polling, and pre-validated thread loops
 * used by platform adapters.
 */

import { setTimeout as delay } from "node:timers/promises";
import { PubKitError, isPubKitError, throwIfAborted } from "./errors.ts";
import type {
  DiagnosticLogger,
  RateLimitInfo,
  ThreadItemReceipt,
  ThreadReceipt,
  ValidationResult,
} from "./types.ts";

export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  throwIfAborted(signal);
  try {
    await delay(ms, undefined, signal ? { signal } : undefined);
  } catch (cause) {
    if (signal?.aborted || (cause instanceof Error && cause.name === "AbortError")) {
      throw new PubKitError("cancelled", "Operation cancelled during wait.", {
        cause: signal?.reason ?? cause,
      });
    }
    throw cause;
  }
}

export interface PaginateCursorParams<TRaw, TItem> {
  maxPages: number;
  maxItems: number;
  initialCursor?: string;
  stopOnEmptyRows?: boolean;
  label: string;
  fetchPage: (params: {
    cursor?: string;
    remaining: number;
    pageNumber: number;
  }) => Promise<{
    rows: readonly TRaw[];
    nextCursor?: string;
    rateLimit?: RateLimitInfo;
  }>;
  mapRow: (row: TRaw) => TItem | null;
  getKey: (item: TItem) => string;
}

export interface PaginateCursorResult<TItem> {
  items: TItem[];
  nextCursor: string | null;
  hasMore: boolean;
  pagesFetched: number;
  rateLimit?: RateLimitInfo;
}

export async function paginateCursor<TRaw, TItem>(
  params: PaginateCursorParams<TRaw, TItem>,
): Promise<PaginateCursorResult<TItem>> {
  const items: TItem[] = [];
  const seen = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor = params.initialCursor?.trim() || undefined;
  if (cursor) seenCursors.add(cursor);
  let pagesFetched = 0;
  let hasMore = false;
  let lastRateLimit: RateLimitInfo | undefined;

  while (pagesFetched < params.maxPages && items.length < params.maxItems) {
    const remaining = params.maxItems - items.length;
    const page = await params.fetchPage({ cursor, remaining, pageNumber: pagesFetched + 1 });
    pagesFetched += 1;
    lastRateLimit = page.rateLimit;

    for (const row of page.rows) {
      const item = params.mapRow(row);
      if (item === null) continue;
      const key = params.getKey(item);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      items.push(item);
    }

    const nextCursor = page.nextCursor;
    if (!nextCursor || (params.stopOnEmptyRows && page.rows.length === 0)) {
      cursor = undefined;
      hasMore = false;
      break;
    }
    if (seenCursors.has(nextCursor)) {
      throw new PubKitError("api.http", `${params.label} pagination cursor repeated.`, {
        details: { cursor: nextCursor },
      });
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
    hasMore = true;
  }

  return { items, nextCursor: cursor ?? null, hasMore, pagesFetched, rateLimit: lastRateLimit };
}

export interface PollUntilDoneParams<T> {
  maxAttempts?: number;
  defaultDelayMs?: number;
  initialDelayMs?: number;
  timeoutMessage: string;
  timeoutDetails?: Record<string, unknown>;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  check: () => Promise<{ done: true; value: T } | { done: false; delayMs?: number }>;
}

export async function pollUntilDone<T>(params: PollUntilDoneParams<T>): Promise<T> {
  const maxAttempts = params.maxAttempts ?? 120;
  const defaultDelayMs = params.defaultDelayMs ?? 2_000;

  if (params.initialDelayMs && params.initialDelayMs > 0) {
    await params.sleep(params.initialDelayMs, params.signal);
  }

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const res = await params.check();
    if (res.done) return res.value;
    if (attempt + 1 < maxAttempts) {
      await params.sleep(res.delayMs ?? defaultDelayMs, params.signal);
    }
  }

  throw new PubKitError(
    "api.timeout",
    params.timeoutMessage,
    params.timeoutDetails ? { details: params.timeoutDetails } : undefined,
  );
}

export interface RunThreadLoopParams<TInput, TResult> {
  platform: string;
  platformLabel: string;
  items: readonly TInput[];
  validateItem: (item: TInput) => ValidationResult;
  buildEffectiveItem: (
    item: TInput,
    index: number,
    completed: readonly ThreadItemReceipt<TResult>[],
  ) => TInput;
  publishItem: (item: TInput, signal?: AbortSignal) => Promise<TResult>;
  delayMs: number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  logger?: DiagnosticLogger;
  signal?: AbortSignal;
}

export async function runThreadLoop<TInput, TResult>(
  params: RunThreadLoopParams<TInput, TResult>,
): Promise<ThreadReceipt<TResult>> {
  if (params.items.length === 0) {
    throw new PubKitError("args.invalid", "Thread requires at least one post item.");
  }

  const results = params.items.map((item) => params.validateItem(item));
  if (!results.every((r) => r.valid)) {
    const errors = results.flatMap((r, idx) =>
      r.issues.filter((i) => i.severity === "error").map((i) => `[item ${idx}] ${i.message}`),
    );
    throw new PubKitError(
      "validation.failed",
      `${params.platformLabel} thread validation failed before posting item 0: ${errors.join("; ")}`,
      { details: { results } },
    );
  }

  const completed: ThreadItemReceipt<TResult>[] = [];
  for (let i = 0; i < params.items.length; i += 1) {
    const effective = params.buildEffectiveItem(params.items[i]!, i, completed);
    try {
      if (i > 0 && params.delayMs > 0) {
        await params.sleep(params.delayMs, params.signal);
      }
      const created = await params.publishItem(effective, params.signal);
      completed.push({ index: i, result: created });
    } catch (err) {
      const code = isPubKitError(err) ? err.code : "runtime.error";
      const message = err instanceof Error ? err.message : String(err);
      params.logger?.error(
        `${params.platform}.thread.failed`,
        `${params.platformLabel} thread failed at item ${i} (${completed.length} already published)`,
        { failed_index: i, completed_count: completed.length, code },
        err,
      );
      return {
        ok: false,
        partial: completed.length > 0,
        completed,
        failedIndex: i,
        error: {
          code,
          message,
          ...(isPubKitError(err) && err.httpStatus !== undefined ? { httpStatus: err.httpStatus } : {}),
          ...(isPubKitError(err) && err.rateLimit ? { rateLimit: err.rateLimit } : {}),
        },
      };
    }
  }

  return { ok: true, partial: false, completed };
}
