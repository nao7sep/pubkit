/**
 * Single-owner session store with optional atomic `0600` disk persistence and
 * inter-process exclusive lockfile protection around single-use refresh token rotation.
 */

import { mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { writeBytesAtomic } from "./canonical.ts";
import { decodeStoredSecret, encodeObfSecret, warnIfLoosePosixPermissions } from "./credentials.ts";
import { PubKitError, fsError, throwIfAborted } from "./errors.ts";
import type { PlatformId } from "./types.ts";

export const SESSION_FORMAT = "pubkit/session@1";

export interface StoredSessionRecord {
  format: typeof SESSION_FORMAT;
  platform: PlatformId;
  accountId: string;
  accessToken: string;
  refreshToken?: string;
  issuedAt?: string;
  expiresAt?: string;
  endpoint?: string;
  extra?: Record<string, string>;
}

export interface SessionStoreOptions {
  platform: PlatformId;
  sessionFile?: string;
  staleLockMs?: number;
  lockWaitTimeoutMs?: number;
  now?: () => number;
  onWarn?: (message: string) => void;
}

function encodeSessionForDisk(session: StoredSessionRecord): Uint8Array {
  const diskObj = {
    format: SESSION_FORMAT,
    platform: session.platform,
    accountId: session.accountId,
    accessToken: encodeObfSecret(session.accessToken),
    ...(session.refreshToken ? { refreshToken: encodeObfSecret(session.refreshToken) } : {}),
    ...(session.issuedAt ? { issuedAt: session.issuedAt } : {}),
    ...(session.expiresAt ? { expiresAt: session.expiresAt } : {}),
    ...(session.endpoint ? { endpoint: session.endpoint } : {}),
    ...(session.extra ? { extra: session.extra } : {}),
  };
  return Buffer.from(`${JSON.stringify(diskObj, null, 2)}\n`, "utf8");
}

function decodeSessionFromDisk(raw: string, filePath: string, expectedPlatform: PlatformId): StoredSessionRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new PubKitError("store.invalid", `Session file is not valid JSON: ${filePath}`, {
      cause,
      details: { path: filePath },
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PubKitError("store.invalid", `Session file must be a JSON object: ${filePath}`);
  }
  const obj = parsed as Record<string, unknown>;
  const format = obj["format"];
  if (typeof format !== "string") {
    throw new PubKitError("store.invalid", `Session file is missing format header: ${filePath}`);
  }
  const match = /^pubkit\/session@([1-9][0-9]*)$/.exec(format);
  if (!match) {
    throw new PubKitError("store.invalid", `Unexpected session format "${format}": ${filePath}`);
  }
  if (Number(match[1]) > 1) {
    throw new PubKitError("store.newerFormat", `Session file uses newer format "${format}": ${filePath}`);
  }
  if (obj["platform"] !== expectedPlatform) {
    throw new PubKitError(
      "store.invalid",
      `Session file platform mismatch: expected "${expectedPlatform}", got "${String(obj["platform"])}"`,
    );
  }
  const accessToken = decodeStoredSecret(obj["accessToken"]);
  if (!accessToken) {
    throw new PubKitError("store.invalid", `Session file has invalid accessToken: ${filePath}`);
  }
  const refreshToken =
    obj["refreshToken"] !== undefined ? decodeStoredSecret(obj["refreshToken"]) ?? undefined : undefined;
  const accountId = typeof obj["accountId"] === "string" ? obj["accountId"] : "";
  return {
    format: SESSION_FORMAT,
    platform: expectedPlatform,
    accountId,
    accessToken,
    refreshToken,
    issuedAt: typeof obj["issuedAt"] === "string" ? obj["issuedAt"] : undefined,
    expiresAt: typeof obj["expiresAt"] === "string" ? obj["expiresAt"] : undefined,
    endpoint: typeof obj["endpoint"] === "string" ? obj["endpoint"] : undefined,
    extra:
      obj["extra"] && typeof obj["extra"] === "object" && !Array.isArray(obj["extra"])
        ? (obj["extra"] as Record<string, string>)
        : undefined,
  };
}

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new PubKitError("cancelled", "Operation cancelled while waiting for session lock.", { cause: signal?.reason }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class SessionStore {
  private readonly platform: PlatformId;
  private readonly sessionFile?: string;
  private readonly staleLockMs: number;
  private readonly lockWaitTimeoutMs: number;
  private readonly now: () => number;
  private readonly onWarn?: (message: string) => void;
  private cached: StoredSessionRecord | null = null;
  private serialChain: Promise<unknown> = Promise.resolve();

  constructor(options: SessionStoreOptions) {
    this.platform = options.platform;
    this.sessionFile = options.sessionFile;
    this.staleLockMs = options.staleLockMs ?? 30_000;
    this.lockWaitTimeoutMs = options.lockWaitTimeoutMs ?? 15_000;
    this.now = options.now ?? (() => Date.now());
    this.onWarn = options.onWarn;
  }

  getCached(): StoredSessionRecord | null {
    return this.cached;
  }

  async load(): Promise<StoredSessionRecord | null> {
    if (this.cached) return this.cached;
    if (!this.sessionFile) return null;
    await warnIfLoosePosixPermissions(this.sessionFile, this.onWarn);
    try {
      const raw = await readFile(this.sessionFile, "utf8");
      this.cached = decodeSessionFromDisk(raw, this.sessionFile, this.platform);
      return this.cached;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return null;
      }
      if (err instanceof PubKitError) throw err;
      throw fsError(this.sessionFile, "reading session file", err);
    }
  }

  async save(session: StoredSessionRecord): Promise<void> {
    this.cached = session;
    if (!this.sessionFile) return;
    await writeBytesAtomic(this.sessionFile, encodeSessionForDisk(session), 0o600);
  }

  /**
   * Serializes session acquisition/refresh in-process AND across processes sharing
   * the same `--session-file` via an exclusive lockfile so single-use refresh tokens
   * cannot race and invalidate each other.
   */
  async ensureSession(
    isFresh: (session: StoredSessionRecord | null) => boolean,
    refreshFn: (current: StoredSessionRecord | null) => Promise<StoredSessionRecord>,
    signal?: AbortSignal,
  ): Promise<StoredSessionRecord> {
    throwIfAborted(signal);
    const run = async (): Promise<StoredSessionRecord> => {
      throwIfAborted(signal);
      const loaded = await this.load();
      if (loaded && isFresh(loaded)) {
        return loaded;
      }

      if (!this.sessionFile) {
        const next = await refreshFn(loaded);
        this.cached = next;
        return next;
      }

      return this.withFileLock(async () => {
        // Re-read from disk after acquiring the lock: a sibling process may have just refreshed.
        this.cached = null;
        const latestOnDisk = await this.load();
        if (latestOnDisk && isFresh(latestOnDisk)) {
          return latestOnDisk;
        }
        const next = await refreshFn(latestOnDisk);
        await this.save(next);
        return next;
      }, signal);
    };

    const nextPromise = this.serialChain.then(run, run);
    this.serialChain = nextPromise.catch(() => {});
    return nextPromise;
  }

  private async withFileLock<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const lockPath = `${this.sessionFile}.lock`;
    await mkdir(path.dirname(lockPath), { recursive: true });
    const deadline = this.now() + this.lockWaitTimeoutMs;
    let acquired = false;

    while (!acquired) {
      throwIfAborted(signal);
      try {
        const fh = await open(lockPath, "wx", 0o600);
        try {
          await fh.writeFile(`${process.pid}:${this.now()}\n`, "utf8");
        } finally {
          await fh.close();
        }
        acquired = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
          throw fsError(lockPath, "acquiring session lockfile", err);
        }
        // Check for stale lock from a crashed process.
        try {
          const info = await stat(lockPath);
          if (this.now() - info.mtimeMs > this.staleLockMs) {
            await unlink(lockPath).catch(() => {});
            continue;
          }
        } catch {
          // Lock vanished concurrently; retry immediately.
          continue;
        }
        if (this.now() >= deadline) {
          throw new PubKitError(
            "api.timeout",
            `Timed out waiting for session lockfile: ${lockPath}`,
            { details: { lockPath } },
          );
        }
        await sleepAbortable(25, signal);
      }
    }

    try {
      return await fn();
    } finally {
      await unlink(lockPath).catch(() => {});
    }
  }
}
