/**
 * Best-effort Universal JSON Lines diagnostic logger backed by `appkit-ts/node`.
 * Never throws into primary callers, never logs user post content, and redacts credentials.
 */

import { createSessionLogger, type SessionLogger } from "appkit-ts/node";
import { isPubKitError } from "./errors.ts";
import { redactString, sanitizeDiagnosticValue } from "./redact.ts";
import type { DiagnosticErrorPayload, DiagnosticLogger, LogLevel } from "./types.ts";

export interface LoggerOptions {
  logFile?: string;
  stderr?: (line: string) => void;
}

function prepareDiagnosticError(
  err: unknown,
  secrets: readonly string[],
  seen = new WeakSet<object>(),
): DiagnosticErrorPayload {
  if (err instanceof Error) {
    if (seen.has(err)) {
      return { name: err.name || "Error", message: "[circular]" };
    }
    seen.add(err);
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
          ? prepareDiagnosticError(err.cause, secrets, seen)
          : typeof err.cause === "object" && err.cause !== null && seen.has(err.cause)
            ? "[circular]"
            : sanitizeDiagnosticValue(err.cause, secrets);
    }
    return payload;
  }
  return {
    name: "UnknownError",
    message: redactString(String(err), secrets),
  };
}

export class JsonlLogger implements DiagnosticLogger {
  private readonly session: SessionLogger;
  private readonly stderr: (line: string) => void;
  private writeFailureWarned = false;

  constructor(options: LoggerOptions = {}) {
    this.stderr = options.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));

    const hasFile = Boolean(options.logFile);
    this.session = createSessionLogger({
      logFile: options.logFile ?? null,
      debugEnabled: false,
      // Suppress stderr fallback when no --log-file was requested; latch file-write warnings once.
      writeStderr: hasFile
        ? (line) => {
            if (!this.writeFailureWarned) {
              this.writeFailureWarned = true;
              this.stderr(`pubkit: failed to write log file: ${line}`);
            }
          }
        : () => {},
      maskMessage: (message, secrets) => redactString(message, secrets),
      sanitizeData: (data, secrets) => {
        const sanitized = sanitizeDiagnosticValue(data, secrets) as Record<string, unknown>;
        return sanitized && Object.keys(sanitized).length > 0 ? sanitized : undefined;
      },
    });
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
    const safeErr = err !== undefined ? prepareDiagnosticError(err, this.getSecrets()) : undefined;
    void this.session.log?.(level, event, message, data, safeErr);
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
