/**
 * Shared HTTP transport: injectable fetch, timeouts + AbortSignal (wrapping both headers and body
 * reads), rate-limit header parsing, credential-redacted logging, and streaming binary downloads
 * with non-empty / non-HTML validation and durable flush-before-rename.
 */

import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, unlink } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { renameWithRetry, tempPathFor } from "appkit-ts/node";
import { PubKitError, fsError, throwIfAborted } from "./errors.ts";
import { maskUrlCredentials, redactString, sanitizeDiagnosticValue } from "./redact.ts";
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
  timeoutMs?: number;
  /** Optional expected exact byte size (e.g. ATProto blob.size) to reject truncated transfers. */
  expectedBytes?: number;
  signal?: AbortSignal;
}

export interface BinaryDownloadResult {
  status: 200;
  path: string;
  written: boolean;
  bytes: number;
  sha256: string;
  mimeType?: string;
  etag?: string;
  lastModified?: string;
}

export function parseRetryAfterMs(headerValue: string | null, nowMs: number): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isSafeInteger(secs) ? secs * 1000 : undefined;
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
  const user24Limit = num("x-user-limit-24hour-limit");
  const user24Remaining = num("x-user-limit-24hour-remaining");
  const user24Reset = num("x-user-limit-24hour-reset");
  if (user24Remaining !== undefined && (info.remaining === undefined || user24Remaining < info.remaining)) {
    info.limit = user24Limit ?? info.limit;
    info.remaining = user24Remaining;
    info.window = "24h";
    if (user24Reset !== undefined) {
      info.resetAt = new Date(user24Reset * 1000).toISOString();
    }
  }

  // Retry-After (RFC 9110)
  const retryAfterRaw = headers.get("retry-after");
  if (retryAfterRaw !== null) {
    raw["retry-after"] = retryAfterRaw;
    const ms = parseRetryAfterMs(retryAfterRaw, nowMs);
    if (ms !== undefined) info.retryAfterMs = ms;
  }

  // Meta Graph X-App-Usage & X-Business-Use-Case-Usage JSON headers
  const appUsageRaw = headers.get("x-app-usage");
  if (appUsageRaw) {
    raw["x-app-usage"] = appUsageRaw;
    try {
      const parsed = JSON.parse(appUsageRaw) as Record<string, unknown>;
      const pcts = [parsed["call_count"], parsed["total_cputime"], parsed["total_time"]].filter(
        (v): v is number => typeof v === "number" && Number.isFinite(v),
      );
      if (pcts.length > 0) {
        info.usagePercent = Math.max(...pcts);
      }
    } catch {
      // Ignore malformed header
    }
  }

  const bucRaw = headers.get("x-business-use-case-usage");
  if (bucRaw) {
    raw["x-business-use-case-usage"] = bucRaw;
    try {
      const parsed = JSON.parse(bucRaw) as Record<string, Array<Record<string, unknown>>>;
      let maxPct = info.usagePercent ?? 0;
      for (const entries of Object.values(parsed)) {
        if (!Array.isArray(entries)) continue;
        for (const e of entries) {
          for (const key of ["call_count", "total_cputime", "total_time"]) {
            const v = e[key];
            if (typeof v === "number" && Number.isFinite(v) && v > maxPct) {
              maxPct = v;
            }
          }
          if (typeof e["estimated_time_to_regain_access"] === "number" && e["estimated_time_to_regain_access"] > 0) {
            info.retryAfterMs = Math.max(info.retryAfterMs ?? 0, e["estimated_time_to_regain_access"] * 60_000);
          }
        }
      }
      if (maxPct > 0) info.usagePercent = maxPct;
    } catch {
      // Ignore malformed header
    }
  }

  if (Object.keys(raw).length === 0) return undefined;
  info.rawHeaders = raw;
  return info;
}

function safeRead(obj: unknown, key: string): unknown {
  try {
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function sanitizeTransportCause(
  cause: unknown,
  secrets: readonly string[],
  seen = new WeakSet<object>(),
): unknown {
  if (cause === null || cause === undefined) return cause;
  if (typeof cause === "string") return redactString(cause, secrets);
  if (typeof cause !== "object") return cause;
  if (seen.has(cause)) return new Error("[circular]");
  seen.add(cause);

  if (cause instanceof Error) {
    const rawCause = safeRead(cause, "cause");
    const nested =
      rawCause !== undefined
        ? sanitizeTransportCause(rawCause, secrets, seen)
        : undefined;
    const isSyntax = cause instanceof SyntaxError;
    const rawMessage = safeRead(cause, "message");
    const safeMessage = isSyntax
      ? "Invalid JSON syntax."
      : redactString(typeof rawMessage === "string" ? rawMessage : "", secrets);
    const sanitized = isSyntax
      ? new SyntaxError(safeMessage, nested !== undefined ? { cause: nested } : undefined)
      : new Error(safeMessage, nested !== undefined ? { cause: nested } : undefined);
    const rawName = safeRead(cause, "name");
    sanitized.name = isSyntax
      ? "SyntaxError"
      : redactString(typeof rawName === "string" && rawName ? rawName : "Error", secrets);
    const rawStack = isSyntax ? undefined : safeRead(cause, "stack");
    if (!isSyntax && typeof rawStack === "string") {
      sanitized.stack = redactString(rawStack, secrets);
    } else if (isSyntax) {
      delete sanitized.stack;
    }
    const extra = sanitized as unknown as Record<string, unknown>;
    for (const key of ["code", "errno", "syscall"]) {
      const val = safeRead(cause, key);
      if (typeof val === "string") extra[key] = redactString(val, secrets);
      else if (typeof val === "number") extra[key] = val;
    }
    const rawErrors = safeRead(cause, "errors");
    if (Array.isArray(rawErrors)) {
      extra["errors"] = rawErrors.map((item) => sanitizeTransportCause(item, secrets, seen));
    }
    return sanitized;
  }

  return sanitizeDiagnosticValue(cause, secrets);
}

export class HttpTransport {
  private readonly fetchImpl: FetchLike;
  private readonly defaultTimeoutMs: number;
  private readonly logger?: DiagnosticLogger;
  private readonly secrets: string[];
  private readonly now: () => number;
  private readonly parsedRateLimits = new WeakMap<Response, RateLimitInfo | undefined>();

  constructor(options: HttpTransportOptions = {}) {
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.logger = options.logger;
    this.secrets = options.secrets ? [...options.secrets] : [];
    this.now = options.now ?? (() => Date.now());
  }

  addSecrets(secrets: readonly string[]): void {
    for (const s of secrets) {
      if (s && s.length >= 4 && !this.secrets.includes(s)) {
        this.secrets.push(s);
      }
    }
    this.logger?.addSecrets(secrets);
  }

  getSecrets(): readonly string[] {
    return this.secrets;
  }

  private buildSignal(timeoutMs: number, callerSignal?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    if (!callerSignal) return timeoutSignal;
    return AbortSignal.any([callerSignal, timeoutSignal]);
  }

  private rateLimitFor(response: Response): RateLimitInfo | undefined {
    if (this.parsedRateLimits.has(response)) {
      return this.parsedRateLimits.get(response);
    }
    return parseRateLimitHeaders(response.headers, this.now());
  }

  private classifyTransportFailure(
    cause: unknown,
    method: string,
    safeUrl: string,
    timeoutMs: number,
    callerSignal?: AbortSignal,
  ): PubKitError {
    if (cause instanceof PubKitError) return cause;
    const safeCause = sanitizeTransportCause(cause, this.secrets);
    if (callerSignal?.aborted) {
      return new PubKitError("cancelled", `Request cancelled: ${method} ${safeUrl}`, { cause: safeCause });
    }
    if (cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError")) {
      return new PubKitError("api.timeout", `Request timed out after ${timeoutMs}ms: ${method} ${safeUrl}`, {
        cause: safeCause,
        details: { method, url: safeUrl, timeoutMs },
      });
    }
    const msg = redactString(cause instanceof Error ? cause.message : String(cause), this.secrets);
    return new PubKitError("api.network", `Network request failed (${method} ${safeUrl}): ${msg}`, {
      cause: safeCause,
      details: { method, url: safeUrl },
    });
  }

  async requestRaw(url: string, options: HttpRequestOptions = {}): Promise<Response> {
    throwIfAborted(options.signal);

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
      this.parsedRateLimits.set(response, rateLimit);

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
      throw this.classifyTransportFailure(cause, method, safeUrl, timeoutMs, options.signal);
    }
  }

  async requestJson<T = unknown>(url: string, options: HttpRequestOptions = {}): Promise<HttpJsonResponse<T>> {
    const method = (options.method ?? "GET").toUpperCase();
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const safeUrl = maskUrlCredentials(url, this.secrets);
    const response = await this.requestRaw(url, options);
    const rateLimit = this.rateLimitFor(response);

    let rawText: string;
    try {
      rawText = await response.text();
    } catch (cause) {
      throw this.classifyTransportFailure(cause, method, safeUrl, timeoutMs, options.signal);
    }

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
   * Streams a binary asset directly to disk via durable write-flush-rename while computing SHA-256.
   * Rejects empty bodies, HTML error pages served with HTTP 200, and size mismatches.
   */
  async downloadBinaryAtomic(
    url: string,
    destPath: string,
    options: BinaryDownloadOptions = {},
  ): Promise<BinaryDownloadResult> {
    const timeoutMs = options.timeoutMs ?? Math.max(this.defaultTimeoutMs, 300_000);
    const safeUrl = maskUrlCredentials(url, this.secrets);
    const response = await this.requestRaw(url, {
      method: "GET",
      headers: options.headers,
      timeoutMs,
      signal: options.signal,
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const rateLimit = this.rateLimitFor(response);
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

    const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() || undefined;
    if (mimeType && (mimeType === "text/html" || mimeType === "application/xhtml+xml")) {
      await response.body?.cancel().catch(() => {});
      throw new PubKitError(
        "media.processingFailed",
        `Media download returned unexpected "${mimeType}" instead of binary media: ${safeUrl}`,
      );
    }

    const dir = path.dirname(destPath);
    const tmpPath = tempPathFor(destPath);
    const hash = createHash("sha256");
    let bytes = 0;

    let stage: "mkdir" | "stream" | "rename" = "mkdir";
    let firstStreamErrorSource: "read" | "write" | null = null;

    try {
      await mkdir(dir, { recursive: true });
      if (!response.body) {
        throw new PubKitError("media.processingFailed", `Media response had an empty body: ${safeUrl}`);
      }
      stage = "stream";
      const nodeStream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
      nodeStream.on("error", () => {
        if (!firstStreamErrorSource) firstStreamErrorSource = "read";
      });
      nodeStream.on("data", (chunk: Buffer) => {
        bytes += chunk.byteLength;
        hash.update(chunk);
      });
      const out = createWriteStream(tmpPath, { flush: true });
      out.on("error", () => {
        if (!firstStreamErrorSource) firstStreamErrorSource = "write";
      });
      await pipeline(nodeStream, out);

      if (bytes === 0) {
        throw new PubKitError("media.processingFailed", `Media download returned 0 bytes: ${safeUrl}`);
      }
      if (options.expectedBytes !== undefined && options.expectedBytes > 0 && bytes !== options.expectedBytes) {
        throw new PubKitError(
          "media.processingFailed",
          `Media download size mismatch (${bytes} bytes received, expected ${options.expectedBytes}): ${safeUrl}`,
        );
      }

      stage = "rename";
      throwIfAborted(options.signal);
      await renameWithRetry(tmpPath, destPath, { signal: options.signal });
    } catch (cause) {
      await unlink(tmpPath).catch(() => {});
      if (cause instanceof PubKitError) throw cause;
      const safeCause = sanitizeTransportCause(cause, this.secrets);
      if (options.signal?.aborted) {
        throw new PubKitError("cancelled", `Media download cancelled: ${safeUrl}`, { cause: safeCause });
      }
      if (cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError")) {
        throw new PubKitError("api.timeout", `Media download timed out after ${timeoutMs}ms: ${safeUrl}`, {
          cause: safeCause,
        });
      }
      if (stage === "stream" && firstStreamErrorSource !== "write") {
        throw new PubKitError("api.network", `Media download stream interrupted: ${safeUrl}`, {
          cause: safeCause,
        });
      }
      throw fsError(destPath, "streaming binary media download", cause);
    }

    return {
      status: 200,
      path: destPath,
      written: true,
      bytes,
      sha256: hash.digest("hex"),
      mimeType,
      etag: response.headers.get("etag") ?? undefined,
      lastModified: response.headers.get("last-modified") ?? undefined,
    };
  }
}
