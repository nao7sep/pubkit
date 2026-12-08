/**
 * Best-effort Universal JSON Lines diagnostic logger.
 * Never throws into primary callers, never logs user post content, and redacts credentials.
 */

import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { isPubKitError } from "./errors.ts";
import { redactString, sanitizeDiagnosticValue } from "./redact.ts";
import type { DiagnosticErrorPayload, DiagnosticLogEntry, DiagnosticLogger, LogLevel } from "./types.ts";

export interface LoggerOptions {
  logFile?: string;
  onLog?: (entry: DiagnosticLogEntry) => void;
  secrets?: readonly string[];
  now?: () => number;
  debugEnabled?: boolean;
  stderr?: (line: string) => void;
}

function serializeError(err: unknown, secrets: readonly string[], depth = 0): DiagnosticErrorPayload {
  if (depth > 4) {
    return { name: "Error", message: "[Cause chain truncated]" };
  }
  if (err instanceof Error) {
    const payload: DiagnosticErrorPayload = {
      name: err.name || "Error",
      message: redactString(err.message, secrets),
    };
    if (isPubKitError(err)) {
      payload.code = err.code;
    }
    if (err.stack) {
      payload.stack = redactString(err.stack, secrets);
    }
    if ("cause" in err && err.cause !== undefined) {
      payload.cause =
        err.cause instanceof Error
          ? serializeError(err.cause, secrets, depth + 1)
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
  private readonly logFile?: string;
  private readonly onLog?: (entry: DiagnosticLogEntry) => void;
  private readonly secrets: string[];
  private readonly now: () => number;
  private readonly debugEnabled: boolean;
  private readonly stderr: (line: string) => void;
  private writeChain: Promise<void> = Promise.resolve();
  private dirPrepared = false;

  constructor(options: LoggerOptions = {}) {
    this.logFile = options.logFile;
    this.onLog = options.onLog;
    this.secrets = options.secrets ? [...options.secrets] : [];
    this.now = options.now ?? (() => Date.now());
    this.debugEnabled = options.debugEnabled ?? process.env["PUBKIT_DEBUG"] === "1";
    this.stderr = options.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  }

  addSecrets(secrets: readonly string[]): void {
    for (const s of secrets) {
      if (s && s.length >= 4 && !this.secrets.includes(s)) {
        this.secrets.push(s);
      }
    }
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

    const entry: DiagnosticLogEntry = {
      time: new Date(this.now()).toISOString(),
      level,
      event,
      message: redactString(message, this.secrets),
    };

    if (data !== undefined) {
      try {
        const sanitized = sanitizeDiagnosticValue(data, this.secrets) as Record<string, unknown>;
        if (sanitized && Object.keys(sanitized).length > 0) {
          entry.data = sanitized;
        }
      } catch (serErr) {
        entry.level = "warn";
        entry.data = {
          originalEvent: event,
          serializationError: serErr instanceof Error ? serErr.message : String(serErr),
        };
      }
    }

    if (err !== undefined) {
      entry.error = serializeError(err, this.secrets);
    }

    if (this.onLog) {
      try {
        this.onLog(entry);
      } catch (cbErr) {
        this.stderr(
          `pubkit: log callback failed for ${event}: ${cbErr instanceof Error ? cbErr.message : String(cbErr)}`,
        );
      }
    }

    if (this.logFile) {
      let line: string;
      try {
        line = `${JSON.stringify(entry)}\n`;
      } catch (serErr) {
        const fallback: DiagnosticLogEntry = {
          time: entry.time,
          level: "warn",
          event: "log.serialization_failed",
          message: `Failed to serialize log entry for ${event}`,
          data: { reason: serErr instanceof Error ? serErr.message : String(serErr) },
        };
        line = `${JSON.stringify(fallback)}\n`;
      }

      const targetFile = this.logFile;
      this.writeChain = this.writeChain.then(async () => {
        try {
          if (!this.dirPrepared) {
            await mkdir(path.dirname(targetFile), { recursive: true });
            this.dirPrepared = true;
          }
          await appendFile(targetFile, line, "utf8");
        } catch (ioErr) {
          const reason = ioErr instanceof Error ? ioErr.message : String(ioErr);
          this.stderr(`pubkit: failed to write log file (${reason}): ${line.trimEnd()}`);
        }
      });
    }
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

  async flush(deadlineMs = 2000): Promise<void> {
    if (deadlineMs <= 0) {
      await this.writeChain;
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.writeChain,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, deadlineMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

export function createLogger(options: LoggerOptions = {}): JsonlLogger {
  return new JsonlLogger(options);
}
