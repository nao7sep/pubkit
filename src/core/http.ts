/**
 * Shared HTTP transport: injectable fetch, timeouts + AbortSignal, rate-limit header parsing,
 * Retry-After cooldown tracking, credential-redacted logging, and streaming binary downloads.
 */

import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { PubKitError, fsError, throwIfAborted } from "./errors.ts";
import { maskUrlCredentials, redactString } from "./redact.ts";
import type { DiagnosticLogger, FetchLike, RateLimitInfo } from "./types.ts";

export interface HttpTransportOptions {
  fetch?: FetchLike;
  defaultTimeoutMs?: number;
  logger?: DiagnosticLogger;
  secrets?: readonly string[];
  now?: () => number;
}

export interface HttpRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: RequestInit["body"];
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface HttpJsonResponse<T = unknown> {
  status: number;
  headers: Headers;
  rateLimit?: RateLimitInfo;
  data: T;
  rawText: string;
}

export interface BinaryDownloadOptions {
  headers?: Record<string, string>;
  expectedEtag?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface BinaryDownloadResult {
  status: 200 | 304;
  path: string;
  written: boolean;
  bytes: number;
  sha256?: string;
  mimeType?: string;
  etag?: string;
  lastModified?: string;
}

export function parseRetryAfterMs(headerValue: string | null, nowMs: number): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return undefined;
}

export function parseRateLimitHeaders(headers: Headers, nowMs: number): RateLimitInfo | undefined {
  const info: RateLimitInfo = {};
  const raw: Record<string, string> = {};

  const num = (name: string): number | undefined => {
    const v = headers.get(name);
    if (v === null) return undefined;
    raw[name] = v;
    const parsed = Number(v);
    return Number.isFinite(parsed) ? parsed : undefined;
  };

  // Standard X / ATProto headers
  const limit = num("x-rate-limit-limit") ?? num("ratelimit-limit");
  const remaining = num("x-rate-limit-remaining") ?? num("ratelimit-remaining");
  const resetSec = num("x-rate-limit-reset") ?? num("ratelimit-reset");

  if (limit !== undefined) info.limit = limit;
  if (remaining !== undefined) info.remaining = remaining;
  if (resetSec !== undefined) {
    info.resetAt = new Date(resetSec * 1000).toISOString();
  }

  // X 24-hour user write bucket
  const u24Rem = num("x-user-limit-24hour-remaining");
  const u24Limit = num("x-user-limit-24hour-limit");
  const u24Reset = num("x-user-limit-24hour-reset");
  if (u24Rem !== undefined && (info.remaining === undefined || u24Rem < info.remaining)) {
    info.remaining = u24Rem;
    if (u24Limit !== undefined) info.limit = u24Limit;
    if (u24Reset !== undefined) info.resetAt = new Date(u24Reset * 1000).toISOString();
    info.window = "24h";
  }

  // Retry-After
  const retryHeader = headers.get("retry-after");
  if (retryHeader) {
    raw["retry-after"] = retryHeader;
    const retryMs = parseRetryAfterMs(retryHeader, nowMs);
    if (retryMs !== undefined) info.retryAfterMs = retryMs;
  }

  // Meta X-App-Usage / X-Business-Use-Case-Usage JSON usage percentages
  const appUsage = headers.get("x-app-usage");
  if (appUsage) {
    raw["x-app-usage"] = appUsage;
    try {
      const parsed = JSON.parse(appUsage) as Record<string, unknown>;
      const maxPct = Math.max(
        Number(parsed["call_count"] ?? 0),
        Number(parsed["total_cputime"] ?? 0),
        Number(parsed["total_time"] ?? 0),
      );
      if (Number.isFinite(maxPct)) info.usagePercent = maxPct;
    } catch {
      // Ignore malformed usage header
    }
  }

  const bucUsage = headers.get("x-business-use-case-usage");
  if (bucUsage) {
    raw["x-business-use-case-usage"] = bucUsage;
    try {
      const parsed = JSON.parse(bucUsage) as Record<string, Array<Record<string, unknown>>>;
      for (const entries of Object.values(parsed)) {
        if (!Array.isArray(entries)) continue;
        for (const entry of entries) {
          const maxPct = Math.max(
            Number(entry["call_count"] ?? 0),
            Number(entry["total_cputime"] ?? 0),
            Number(entry["total_time"] ?? 0),
          );
          if (Number.isFinite(maxPct)) {
            info.usagePercent = Math.max(info.usagePercent ?? 0, maxPct);
          }
          const regainMin = Number(entry["estimated_time_to_regain_access"] ?? 0);
          if (Number.isFinite(regainMin) && regainMin > 0) {
            info.retryAfterMs = Math.max(info.retryAfterMs ?? 0, regainMin * 60_000);
          }
        }
      }
    } catch {
      // Ignore malformed usage header
    }
  }

  if (Object.keys(raw).length === 0) return undefined;
  info.rawHeaders = raw;
  return info;
}

export class HttpTransport {
  private readonly fetchImpl: FetchLike;
  private readonly defaultTimeoutMs: number;
  private readonly logger?: DiagnosticLogger;
  private readonly secrets: readonly string[];
  private readonly now: () => number;
  private nextAllowedAt = 0;

  constructor(options: HttpTransportOptions = {}) {
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.logger = options.logger;
    this.secrets = options.secrets ?? [];
    this.now = options.now ?? (() => Date.now());
  }

  getCooldownUntil(): number {
    return this.nextAllowedAt;
  }

  private buildSignal(timeoutMs: number, callerSignal?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    if (!callerSignal) return timeoutSignal;
    return AbortSignal.any([callerSignal, timeoutSignal]);
  }

  async requestRaw(url: string, options: HttpRequestOptions = {}): Promise<Response> {
    throwIfAborted(options.signal);
    const nowMs = this.now();
    if (this.nextAllowedAt > nowMs) {
      const retryAfterMs = this.nextAllowedAt - nowMs;
      throw new PubKitError(
        "api.rateLimited",
        `Client is in server-requested rate-limit cooldown for ${retryAfterMs}ms.`,
        { rateLimit: { retryAfterMs } },
      );
    }

    const method = (options.method ?? "GET").toUpperCase();
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const signal = this.buildSignal(timeoutMs, options.signal);
    const safeUrl = maskUrlCredentials(url, this.secrets);
    const started = this.now();

    try {
      const init: RequestInit & { duplex?: "half" } = {
        method,
        headers: options.headers,
        body: options.body,
        signal,
        ...(options.body instanceof ReadableStream ? { duplex: "half" } : {}),
      };
      const response = await this.fetchImpl(url, init);

      const rateLimit = parseRateLimitHeaders(response.headers, this.now());
      if (response.status === 429 && rateLimit?.retryAfterMs && rateLimit.retryAfterMs > 0) {
        this.nextAllowedAt = Math.max(this.nextAllowedAt, this.now() + rateLimit.retryAfterMs);
      }

      this.logger?.info("http.response", `${method} ${safeUrl} -> ${response.status}`, {
        method,
        url: safeUrl,
        status: response.status,
        duration_ms: Math.max(0, this.now() - started),
        ...(rateLimit?.remaining !== undefined ? { rate_remaining: rateLimit.remaining } : {}),
        ...(rateLimit?.usagePercent !== undefined ? { usage_percent: rateLimit.usagePercent } : {}),
      });
      return response;
    } catch (cause) {
      if (options.signal?.aborted) {
        throw new PubKitError("cancelled", `Request cancelled: ${method} ${safeUrl}`, { cause });
      }
      if (cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError")) {
        throw new PubKitError(
          "api.timeout",
          `Request timed out after ${timeoutMs}ms: ${method} ${safeUrl}`,
          { cause, details: { method, url: safeUrl, timeoutMs } },
        );
      }
      const msg = redactString(cause instanceof Error ? cause.message : String(cause), this.secrets);
      const err = new PubKitError("api.network", `Network request failed (${method} ${safeUrl}): ${msg}`, {
        cause,
        details: { method, url: safeUrl },
      });
      this.logger?.error("http.network_error", `Network error on ${method} ${safeUrl}`, { method, url: safeUrl }, err);
      throw err;
    }
  }

  async requestJson<T = unknown>(url: string, options: HttpRequestOptions = {}): Promise<HttpJsonResponse<T>> {
    const response = await this.requestRaw(url, options);
    const rawText = await response.text();
    const rateLimit = parseRateLimitHeaders(response.headers, this.now());
    let data: unknown = null;
    if (rawText.trim().length > 0) {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = rawText;
      }
    }
    return {
      status: response.status,
      headers: response.headers,
      rateLimit,
      data: data as T,
      rawText,
    };
  }

  /**
   * Streams a binary asset directly to disk via atomic temp + rename while computing SHA-256.
   * Supports conditional `If-None-Match` (`304 Not Modified`) to skip unchanged mutable assets.
   */
  async downloadBinaryAtomic(
    url: string,
    destPath: string,
    options: BinaryDownloadOptions = {},
  ): Promise<BinaryDownloadResult> {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.expectedEtag) {
      headers["If-None-Match"] = options.expectedEtag;
    }
    const response = await this.requestRaw(url, {
      method: "GET",
      headers,
      timeoutMs: options.timeoutMs ?? 120_000,
      signal: options.signal,
    });

    if (response.status === 304) {
      let existingBytes = 0;
      try {
        existingBytes = (await stat(destPath)).size;
      } catch {
        // File might not exist if caller passed stale ETag without file.
      }
      return {
        status: 304,
        path: destPath,
        written: false,
        bytes: existingBytes,
        etag: response.headers.get("etag") ?? options.expectedEtag,
        lastModified: response.headers.get("last-modified") ?? undefined,
      };
    }

    if (!response.ok) {
      const safeUrl = maskUrlCredentials(url, this.secrets);
      const rateLimit = parseRateLimitHeaders(response.headers, this.now());
      if (response.status === 429) {
        throw new PubKitError("api.rateLimited", `Media download rate-limited (429): ${safeUrl}`, {
          httpStatus: 429,
          rateLimit,
        });
      }
      throw new PubKitError(
        response.status === 404 ? "api.notFound" : "api.http",
        `Media download failed with HTTP ${response.status}: ${safeUrl}`,
        { httpStatus: response.status, rateLimit },
      );
    }

    const dir = path.dirname(destPath);
    const tmpPath = path.join(dir, `.${path.basename(destPath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    const hash = createHash("sha256");
    let bytes = 0;

    try {
      await mkdir(dir, { recursive: true });
      if (!response.body) {
        throw new PubKitError("api.network", `Media response had an empty body: ${maskUrlCredentials(url, this.secrets)}`);
      }
      const nodeStream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
      nodeStream.on("data", (chunk: Buffer) => {
        bytes += chunk.byteLength;
        hash.update(chunk);
      });
      const out = createWriteStream(tmpPath);
      await pipeline(nodeStream, out);
      await rename(tmpPath, destPath);
    } catch (cause) {
      await unlink(tmpPath).catch(() => {});
      if (cause instanceof PubKitError) throw cause;
      throw fsError(destPath, "streaming binary media download", cause);
    }

    return {
      status: 200,
      path: destPath,
      written: true,
      bytes,
      sha256: hash.digest("hex"),
      mimeType: response.headers.get("content-type")?.split(";")[0]?.trim() || undefined,
      etag: response.headers.get("etag") ?? undefined,
      lastModified: response.headers.get("last-modified") ?? undefined,
    };
  }
}
