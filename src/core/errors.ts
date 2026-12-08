/**
 * Structured errors thrown by PubKit modules and mapped cleanly to CLI exit codes.
 */

import type { RateLimitInfo } from "./types.ts";

export const ERROR_CODES = [
  "args.invalid",
  "auth.missing",
  "auth.failed",
  "auth.scopeMissing",
  "validation.failed",
  "api.rateLimited",
  "api.tierRestricted",
  "api.notFound",
  "api.http",
  "api.network",
  "api.timeout",
  "media.processingFailed",
  "fs.notFound",
  "fs.failed",
  "store.invalid",
  "store.newerFormat",
  "cancelled",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface PubKitErrorOptions {
  cause?: unknown;
  httpStatus?: number;
  rateLimit?: RateLimitInfo;
  details?: Record<string, unknown>;
}

export class PubKitError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus?: number;
  readonly rateLimit?: RateLimitInfo;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, options: PubKitErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "PubKitError";
    this.code = code;
    if (options.httpStatus !== undefined) this.httpStatus = options.httpStatus;
    if (options.rateLimit !== undefined) this.rateLimit = options.rateLimit;
    if (options.details !== undefined) this.details = options.details;
  }
}

export function isPubKitError(value: unknown): value is PubKitError {
  return value instanceof PubKitError;
}

export const CLI_EXIT_CODES = {
  SUCCESS: 0,
  RUNTIME_ERROR: 1,
  USAGE_OR_VALIDATION: 2,
  AUTH_ERROR: 3,
  RATE_LIMITED: 4,
  PARTIAL_FAILURE: 5,
  CANCELLED: 130,
} as const;

export function exitCodeForError(err: unknown): number {
  if (!isPubKitError(err)) {
    return CLI_EXIT_CODES.RUNTIME_ERROR;
  }
  switch (err.code) {
    case "args.invalid":
    case "validation.failed":
      return CLI_EXIT_CODES.USAGE_OR_VALIDATION;
    case "auth.missing":
    case "auth.failed":
    case "auth.scopeMissing":
      return CLI_EXIT_CODES.AUTH_ERROR;
    case "api.rateLimited":
      return CLI_EXIT_CODES.RATE_LIMITED;
    case "cancelled":
      return CLI_EXIT_CODES.CANCELLED;
    default:
      return CLI_EXIT_CODES.RUNTIME_ERROR;
  }
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new PubKitError("cancelled", "Operation cancelled.", { cause: signal.reason });
  }
}

export function fsError(filePath: string, action: string, cause: unknown): PubKitError {
  const err = cause as NodeJS.ErrnoException | undefined;
  if (err?.code === "ENOENT") {
    return new PubKitError("fs.notFound", `File not found while ${action}: ${filePath}`, {
      cause,
      details: { path: filePath },
    });
  }
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new PubKitError("fs.failed", `File operation failed while ${action} (${filePath}): ${detail}`, {
    cause,
    details: { path: filePath },
  });
}
