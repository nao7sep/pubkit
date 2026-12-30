/**
 * Atomic, POSIX-0600 session persistence for rotating ATProto / Meta tokens,
 * bound to platform + accountId + endpoint with in-process serialization.
 */

import { open, type FileHandle } from "node:fs/promises";
import { assertPubKitFileHeader, resolveSymlinkTarget, writeBytesAtomic } from "./canonical.ts";
import { decodeStoredSecret, encodeObfSecret, loosePermissionNote, tightenOpenFilePermissions } from "./credentials.ts";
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
}

export interface SessionBinding {
  accountId?: string;
  endpoint?: string;
}

export interface SessionStoreOptions {
  platform: PlatformId;
  sessionFile?: string;
  /** Expected account/endpoint binding; prevents cross-account session mixups. */
  binding?: SessionBinding;
  onWarn?: (message: string) => void;
}

function encodeSessionForDisk(session: StoredSessionRecord): Buffer {
  const diskObj: Record<string, unknown> = {
    format: SESSION_FORMAT,
    platform: session.platform,
    accountId: session.accountId,
    accessToken: encodeObfSecret(session.accessToken),
    ...(session.refreshToken ? { refreshToken: encodeObfSecret(session.refreshToken) } : {}),
    ...(session.issuedAt ? { issuedAt: session.issuedAt } : {}),
    ...(session.expiresAt ? { expiresAt: session.expiresAt } : {}),
    ...(session.endpoint ? { endpoint: session.endpoint } : {}),
  };
  return Buffer.from(`${JSON.stringify(diskObj, null, 2)}\n`, "utf8");
}

function assertMatchesBinding(
  session: StoredSessionRecord,
  binding: SessionBinding | undefined,
  filePath?: string,
): void {
  if (!binding) return;
  const suffix = filePath ? ` (${filePath})` : "";
  if (binding.accountId !== undefined && session.accountId !== binding.accountId) {
    throw new PubKitError(
      "store.invalid",
      `Session file account mismatch${suffix}: expected "${binding.accountId}", got "${session.accountId}". Use a separate --session-file per account.`,
    );
  }
  if (binding.endpoint !== undefined && session.endpoint !== binding.endpoint) {
    throw new PubKitError(
      "store.invalid",
      `Session file endpoint mismatch${suffix}: expected "${binding.endpoint}", got "${session.endpoint ?? ""}".`,
    );
  }
}

function decodeSessionFromDisk(
  raw: string,
  filePath: string,
  expectedPlatform: PlatformId,
): StoredSessionRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PubKitError("store.invalid", `Session file is not valid JSON: ${filePath}`, {
      details: { path: filePath },
    });
  }
  const obj = assertPubKitFileHeader(parsed, "session", filePath, "Session file");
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
    accountId: typeof obj["accountId"] === "string" ? obj["accountId"] : "",
    accessToken,
    refreshToken,
    issuedAt: typeof obj["issuedAt"] === "string" ? obj["issuedAt"] : undefined,
    expiresAt: typeof obj["expiresAt"] === "string" ? obj["expiresAt"] : undefined,
    endpoint: typeof obj["endpoint"] === "string" ? obj["endpoint"] : undefined,
  };
}

export class SessionStore {
  private readonly platform: PlatformId;
  private readonly sessionFile?: string;
  private binding?: SessionBinding;
  private readonly onWarn?: (message: string) => void;
  private cached: StoredSessionRecord | null = null;
  private serialChain: Promise<unknown> = Promise.resolve();

  constructor(options: SessionStoreOptions) {
    this.platform = options.platform;
    this.sessionFile = options.sessionFile;
    this.binding = options.binding;
    this.onWarn = options.onWarn;
  }

  setBinding(binding: SessionBinding): void {
    this.binding = { ...this.binding, ...binding };
  }

  async load(): Promise<StoredSessionRecord | null> {
    if (this.cached) {
      assertMatchesBinding(this.cached, this.binding, this.sessionFile);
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
      let decoded: StoredSessionRecord;
      try {
        decoded = decodeSessionFromDisk(raw, targetFile, this.platform);
      } catch (err) {
        if (err instanceof PubKitError) {
          const note = await loosePermissionNote(fh);
          if (note) {
            throw new PubKitError(err.code, `${err.message}${note}`, { details: err.details });
          }
        }
        throw err;
      }
      assertMatchesBinding(decoded, this.binding, targetFile);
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

  async save(session: StoredSessionRecord): Promise<void> {
    // Update in-memory cache before persisting so single-use rotated refresh tokens survive disk-write failures.
    this.cached = session;
    if (!this.sessionFile) return;
    await writeBytesAtomic(this.sessionFile, encodeSessionForDisk(session), 0o600);
  }

  /**
   * Serializes session acquisition/refresh in-process and persists atomically to `--session-file` when configured.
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
      const next = await refreshFn(loaded);
      await this.save(next);
      return next;
    };

    const nextPromise = this.serialChain.then(run, run);
    this.serialChain = nextPromise.catch(() => {});
    return nextPromise;
  }
}
