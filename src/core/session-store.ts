/**
 * Atomic, POSIX-0600, ownership-verified lockfile-protected session persistence for rotating
 * OAuth 2.0 / ATProto / Meta tokens, bound to platform + accountId + authMode + endpoint.
 */

import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, stat, unlink, utimes, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { resolveSymlinkTarget, writeBytesAtomic } from "./canonical.ts";
import { decodeStoredSecret, encodeObfSecret, tightenOpenFilePermissions } from "./credentials.ts";
import { PubKitError, fsError, throwIfAborted } from "./errors.ts";
import { sleep } from "./sleep.ts";
import type { PlatformId } from "./types.ts";

export const SESSION_FORMAT = "pubkit/session@1";

export interface StoredSessionRecord {
  format: typeof SESSION_FORMAT;
  platform: PlatformId;
  accountId: string;
  authMode?: string;
  accessToken: string;
  refreshToken?: string;
  issuedAt?: string;
  expiresAt?: string;
  endpoint?: string;
}

export interface SessionBinding {
  accountId?: string;
  authMode?: string;
  endpoint?: string;
}

export interface SessionStoreOptions {
  platform: PlatformId;
  sessionFile?: string;
  /** Expected account/mode/endpoint binding; prevents cross-account session mixups. */
  binding?: SessionBinding;
  staleLockMs?: number;
  lockWaitTimeoutMs?: number;
  now?: () => number;
  onWarn?: (message: string) => void;
}

function encodeSessionForDisk(session: StoredSessionRecord): Buffer {
  const diskObj: Record<string, unknown> = {
    format: SESSION_FORMAT,
    platform: session.platform,
    accountId: session.accountId,
    ...(session.authMode ? { authMode: session.authMode } : {}),
    accessToken: encodeObfSecret(session.accessToken),
    ...(session.refreshToken ? { refreshToken: encodeObfSecret(session.refreshToken) } : {}),
    ...(session.issuedAt ? { issuedAt: session.issuedAt } : {}),
    ...(session.expiresAt ? { expiresAt: session.expiresAt } : {}),
    ...(session.endpoint ? { endpoint: session.endpoint } : {}),
  };
  return Buffer.from(`${JSON.stringify(diskObj, null, 2)}\n`, "utf8");
}

function decodeSessionFromDisk(
  raw: string,
  filePath: string,
  expectedPlatform: PlatformId,
  binding?: SessionBinding,
): StoredSessionRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PubKitError("store.invalid", `Session file is not valid JSON: ${filePath}`, {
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
  const accountId = typeof obj["accountId"] === "string" ? obj["accountId"] : "";
  const authMode = typeof obj["authMode"] === "string" ? obj["authMode"] : undefined;
  const endpoint = typeof obj["endpoint"] === "string" ? obj["endpoint"] : undefined;

  if (binding) {
    if (binding.accountId !== undefined && accountId !== binding.accountId) {
      throw new PubKitError(
        "store.invalid",
        `Session file account mismatch (${filePath}): expected "${binding.accountId}", got "${accountId}". Use a separate --session-file per account.`,
      );
    }
    if (binding.authMode !== undefined && authMode !== binding.authMode) {
      throw new PubKitError(
        "store.invalid",
        `Session file authMode mismatch (${filePath}): expected "${binding.authMode}", got "${authMode ?? ""}".`,
      );
    }
    if (binding.endpoint !== undefined && endpoint !== binding.endpoint) {
      throw new PubKitError(
        "store.invalid",
        `Session file endpoint mismatch (${filePath}): expected "${binding.endpoint}", got "${endpoint ?? ""}".`,
      );
    }
  }

  const accessToken = decodeStoredSecret(obj["accessToken"]);
  if (!accessToken) {
    throw new PubKitError("store.invalid", `Session file has invalid accessToken: ${filePath}`);
  }
  let refreshToken: string | undefined;
  if (obj["refreshToken"] !== undefined) {
    const decodedRefresh = decodeStoredSecret(obj["refreshToken"]);
    if (!decodedRefresh) {
      throw new PubKitError("store.invalid", `Session file has invalid refreshToken: ${filePath}`);
    }
    refreshToken = decodedRefresh;
  }

  return {
    format: SESSION_FORMAT,
    platform: expectedPlatform,
    accountId,
    authMode,
    accessToken,
    refreshToken,
    issuedAt: typeof obj["issuedAt"] === "string" ? obj["issuedAt"] : undefined,
    expiresAt: typeof obj["expiresAt"] === "string" ? obj["expiresAt"] : undefined,
    endpoint,
  };
}

export class SessionStore {
  private readonly platform: PlatformId;
  private readonly sessionFile?: string;
  private binding?: SessionBinding;
  private readonly staleLockMs: number;
  private readonly lockWaitTimeoutMs: number;
  private readonly now: () => number;
  private readonly onWarn?: (message: string) => void;
  private cached: StoredSessionRecord | null = null;
  private serialChain: Promise<unknown> = Promise.resolve();

  constructor(options: SessionStoreOptions) {
    this.platform = options.platform;
    this.sessionFile = options.sessionFile;
    this.binding = options.binding;
    // Ensure lock wait timeout exceeds staleLockMs so a waiter can always recover from a crashed holder.
    this.staleLockMs = options.staleLockMs ?? 60_000;
    this.lockWaitTimeoutMs = options.lockWaitTimeoutMs ?? Math.max(90_000, this.staleLockMs + 15_000);
    this.now = options.now ?? (() => Date.now());
    this.onWarn = options.onWarn;
  }

  hasFile(): boolean {
    return Boolean(this.sessionFile);
  }

  setBinding(binding: SessionBinding): void {
    this.binding = { ...this.binding, ...binding };
  }

  async load(): Promise<StoredSessionRecord | null> {
    if (this.cached) {
      this.assertMatchesBinding(this.cached);
      return this.cached;
    }
    if (!this.sessionFile) return null;
    const targetFile = await resolveSymlinkTarget(this.sessionFile);
    let fh: FileHandle;
    try {
      fh = await open(targetFile, "r");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return null;
      }
      throw fsError(targetFile, "reading session file", err);
    }
    try {
      const raw = await fh.readFile("utf8");
      const decoded = decodeSessionFromDisk(raw, targetFile, this.platform, this.binding);
      // Tighten loose POSIX permissions on the exact same open FD only after verifying the PubKit session header.
      await tightenOpenFilePermissions(fh, targetFile, this.onWarn);
      this.cached = decoded;
      return this.cached;
    } catch (err) {
      if (err instanceof PubKitError) throw err;
      throw fsError(targetFile, "reading session file", err);
    } finally {
      await fh.close();
    }
  }

  private assertMatchesBinding(session: StoredSessionRecord): void {
    if (!this.binding) return;
    if (this.binding.accountId !== undefined && session.accountId !== this.binding.accountId) {
      throw new PubKitError(
        "store.invalid",
        `Session account mismatch: expected "${this.binding.accountId}", got "${session.accountId}".`,
      );
    }
    if (this.binding.authMode !== undefined && session.authMode !== this.binding.authMode) {
      throw new PubKitError(
        "store.invalid",
        `Session authMode mismatch: expected "${this.binding.authMode}", got "${session.authMode ?? ""}".`,
      );
    }
    if (this.binding.endpoint !== undefined && session.endpoint !== this.binding.endpoint) {
      throw new PubKitError(
        "store.invalid",
        `Session endpoint mismatch: expected "${this.binding.endpoint}", got "${session.endpoint ?? ""}".`,
      );
    }
  }

  async save(session: StoredSessionRecord): Promise<void> {
    this.cached = session;
    if (!this.sessionFile) return;
    await writeBytesAtomic(this.sessionFile, encodeSessionForDisk(session), 0o600);
  }

  /**
   * Serializes session acquisition/refresh in-process AND across processes sharing
   * the same `--session-file` via an ownership-verified exclusive lockfile so single-use
   * refresh tokens cannot race and invalidate each other.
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
    const resolvedSessionFile = await resolveSymlinkTarget(this.sessionFile!);
    const lockPath = `${resolvedSessionFile}.lock`;
    await mkdir(path.dirname(lockPath), { recursive: true });
    const deadline = this.now() + this.lockWaitTimeoutMs;
    const ownerToken = `${process.pid}:${randomBytes(8).toString("hex")}`;
    let acquired = false;
    let consecutiveStatErrors = 0;

    while (!acquired) {
      throwIfAborted(signal);
      try {
        const fh = await open(lockPath, "wx", 0o600);
        try {
          await fh.writeFile(`${ownerToken}\n`, "utf8");
        } finally {
          await fh.close();
        }
        acquired = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
          throw fsError(lockPath, "acquiring session lockfile", err);
        }

        // Check for stale lock from a crashed process; use atomic rename-aside to avoid deleting a winner's fresh lock.
        try {
          const info = await stat(lockPath);
          consecutiveStatErrors = 0;
          if (info.isDirectory()) {
            throw new PubKitError("store.invalid", `Session lock path is a directory: ${lockPath}`);
          }
          if (this.now() - info.mtimeMs > this.staleLockMs) {
            await this.tryReapStaleLock(lockPath, info.ino);
          }
        } catch (statErr) {
          if (statErr instanceof PubKitError) throw statErr;
          if ((statErr as NodeJS.ErrnoException)?.code !== "ENOENT") {
            consecutiveStatErrors += 1;
            if (consecutiveStatErrors >= 5) {
              throw fsError(lockPath, "inspecting session lockfile", statErr);
            }
          }
        }

        if (this.now() >= deadline) {
          throw new PubKitError(
            "api.timeout",
            `Timed out waiting for session lockfile: ${lockPath}`,
            { details: { lockPath } },
          );
        }
        await sleep(25, signal);
      }
    }

    // Refresh lockfile mtime periodically while held so legitimately slow refreshes are never reaped as stale.
    const heartbeatMs = Math.max(1_000, Math.floor(this.staleLockMs / 3));
    const heartbeat = setInterval(() => {
      const nowDate = new Date(this.now());
      void utimes(lockPath, nowDate, nowDate).catch(() => {});
    }, heartbeatMs);
    heartbeat.unref?.();

    try {
      return await fn();
    } finally {
      clearInterval(heartbeat);
      // Only remove the lockfile if we still own it (never unlink a successor's lock).
      try {
        const currentOwner = (await readFile(lockPath, "utf8")).trim();
        if (currentOwner === ownerToken) {
          await unlink(lockPath).catch(() => {});
        }
      } catch {
        // Lock already gone.
      }
    }
  }

  /**
   * Serializes stale-lock reaping behind an exclusive `.reap` lock and re-verifies both
   * inode and staleness before unlinking so a waiter can never remove a freshly acquired lock.
   */
  private async tryReapStaleLock(lockPath: string, expectedIno: number): Promise<void> {
    const reapPath = `${lockPath}.reap`;
    let reapFh: Awaited<ReturnType<typeof open>> | null = null;
    try {
      reapFh = await open(reapPath, "wx", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
        // Reap an abandoned .reap lock only if it is itself stale.
        try {
          const reapInfo = await stat(reapPath);
          if (this.now() - reapInfo.mtimeMs > this.staleLockMs) {
            await unlink(reapPath).catch(() => {});
          }
        } catch {
          // Ignore race.
        }
      }
      return;
    }
    try {
      const freshInfo = await stat(lockPath);
      if (
        !freshInfo.isDirectory() &&
        freshInfo.ino === expectedIno &&
        this.now() - freshInfo.mtimeMs > this.staleLockMs
      ) {
        await unlink(lockPath).catch(() => {});
      }
    } catch {
      // Lock already removed or replaced.
    } finally {
      await reapFh.close().catch(() => {});
      await unlink(reapPath).catch(() => {});
    }
  }
}
