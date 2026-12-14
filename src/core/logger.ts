/**
 * Best-effort Universal JSON Lines diagnostic logger backed by `appkit-ts/node`.
 * Never throws into primary callers, never logs user post content, and redacts credentials.
 */

import { createSessionLogger, type SessionLogger } from "appkit-ts/node";
import { isPubKitError } from "./errors.ts";
import { redactString, sanitizeDiagnosticValue } from "./redact.ts";
import type { DiagnosticErrorPayload, DiagnosticLogEntry, DiagnosticLogger, LogLevel } from "./types.ts";

export interface LoggerOptions {
  logFile?: string;
  onLog?: (entry: DiagnosticLogEntry) => void;
  secrets?: readonly string[];
  now?: () => number;
  stderr?: (line: string) => void;
  /** Enable `debug` level events (defaults to `process.env.PUBKIT_DEBUG === "1"`). */
  debug?: boolean;
}

function prepareDiagnosticError(err: unknown, secrets: readonly string[], depth = 0): DiagnosticErrorPayload {
  if (depth > 4) {
    return { name: "Error", message: "[Cause chain truncated]" };
  }
  if (err instanceof Error) {
    // Strip raw V8 SyntaxError snippets so malformed credential/draft JSON never leaks into logs.
    const rawMsg = err instanceof SyntaxError ? "Invalid JSON syntax" : err.message;
    const payload: DiagnosticErrorPayload = {
      name: err.name || "Error",
      message: redactString(rawMsg, secrets),
    };
    if (isPubKitError(err)) {
      payload.code = err.code;
    }
    if (err.stack && !(err instanceof SyntaxError)) {
      payload.stack = redactString(err.stack, secrets);
    }
    if ("cause" in err && err.cause !== undefined) {
      payload.cause =
        err.cause instanceof Error
          ? prepareDiagnosticError(err.cause, secrets, depth + 1)
          : sanitizeDiagnosticValue(err.cause, secrets);
    }
    return payload;
  }
  return {
    name: "UnknownError",
    message: redactString(String(err), secrets),
  };
}

function toDiagnosticEntry(raw: Record<string, unknown>): DiagnosticLogEntry {
  if (
    raw["event"] === "log.serialization_failed" &&
    raw["data"] === undefined &&
    "originalEvent" in raw
  ) {
    return {
      time: String(raw["time"] ?? ""),
      level: "warn",
      event: "log.serialization_failed",
      message: String(raw["message"] ?? "Failed to serialize log data"),
      data: {
        originalEvent: raw["originalEvent"],
        ...(raw["reason"] !== undefined ? { serializationError: raw["reason"] } : {}),
      },
    };
  }
  return raw as unknown as DiagnosticLogEntry;
}

export class JsonlLogger implements DiagnosticLogger {
  private readonly session: SessionLogger;
  private readonly stderr: (line: string) => void;
  private readonly debugEnabled: boolean;
  private writeFailureWarned = false;

  constructor(options: LoggerOptions = {}) {
    this.stderr = options.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
    this.debugEnabled = options.debug ?? process.env["PUBKIT_DEBUG"] === "1";

    const hasFile = Boolean(options.logFile);
    this.session = createSessionLogger({
      logFile: options.logFile ?? null,
      debugEnabled: this.debugEnabled,
      now: options.now ? () => new Date(options.now!()) : undefined,
      // Suppress stderr fallback when no --log-file was requested; latch file-write warnings once.
      writeStderr: hasFile
        ? (line) => {
            if (!this.writeFailureWarned) {
              this.writeFailureWarned = true;
              this.stderr(`pubkit: failed to write log file: ${line}`);
            }
          }
        : () => {},
      onLog: options.onLog
        ? (entry) => {
            const normalized = toDiagnosticEntry(entry);
            try {
              options.onLog!(normalized);
            } catch (cbErr) {
              const reason = redactString(
                cbErr instanceof Error ? cbErr.message : String(cbErr),
                this.getSecrets(),
              );
              this.stderr(`pubkit: log callback failed for ${normalized.event}: ${reason}`);
            }
          }
        : undefined,
      maskMessage: (message, secrets) => redactString(message, secrets),
      sanitizeData: (data, secrets) => {
        const sanitized = sanitizeDiagnosticValue(data, secrets) as Record<string, unknown>;
        return sanitized && Object.keys(sanitized).length > 0 ? sanitized : undefined;
      },
    });

    if (options.secrets) {
      this.addSecrets(options.secrets);
    }
  }

  addSecrets(secrets: readonly string[]): void {
    for (const s of secrets) {
      if (s && s.length >= 4) {
        this.session.maskSecret(s);
      }
    }
  }

  getSecrets(): readonly string[] {
    return this.session.getSecrets();
  }

  log(
    level: LogLevel,
    event: string,
    message: string,
    data?: Record<string, unknown>,
    err?: unknown,
  ): void {
    if (level === "debug" && !this.debugEnabled) {
      return;
    }
    const safeErr = err !== undefined ? prepareDiagnosticError(err, this.getSecrets()) : undefined;
    void this.session.log?.(level, event, message, data, safeErr);
  }

  debug(event: string, message: string, data?: Record<string, unknown>): void {
    this.log("debug", event, message, data);
  }

  info(event: string, message: string, data?: Record<string, unknown>): void {
    this.log("info", event, message, data);
  }

  warn(event: string, message: string, data?: Record<string, unknown>, err?: unknown): void {
    this.log("warn", event, message, data, err);
  }

  error(event: string, message: string, data?: Record<string, unknown>, err?: unknown): void {
    this.log("error", event, message, data, err);
  }

  async flush(): Promise<void> {
    await this.session.flush();
  }
}

export function createLogger(options: LoggerOptions = {}): JsonlLogger {
  return new JsonlLogger(options);
}
