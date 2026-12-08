/**
 * Bluesky / AT Protocol client: HTTPS-enforced DID/PDS discovery, lock-safe single-use JWT refresh,
 * rich-text facets, atomic post+gates via applyWrites, 3+ level self-reply threads, streaming
 * 5-step video upload, authoritative PDS listRecords sync, lossless getBlob media archival,
 * and 25-URI batch metrics lookup.
 */

import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import {
  HttpTransport,
  PubKitError,
  SESSION_FORMAT,
  SessionStore,
  archiveMediaList,
  collectCredentialSecrets,
  filterRecentIdsBeforeFetch,
  isPubKitError,
  mergeExistingMediaList,
  normalizeUtcTimestamp,
  persistRefreshedMetrics,
  readSyncState,
  redactString,
  resolveStorageLayout,
  runArchiveSync,
  sleep as defaultSleep,
  type StorageLayout,
  type StoredSessionRecord,
  type ThreadReceipt,
  type ValidationResult,
} from "../../core/index.ts";
import { detectBlueskyFacets } from "./facets.ts";
import {
  assertHttpsPdsEndpoint,
  decodeJwtExpMs,
  generateTid,
  isBlueskyEntrywayHost,
  isBlueskyHostedPds,
  parseAtUri,
  resolveDidDocument,
  resolveHandleToDid,
  type ResolvedIdentity,
} from "./pds.ts";
import type {
  BlueskyBlobRef,
  BlueskyClientOptions,
  BlueskyFeedResult,
  BlueskyMediaRecord,
  BlueskyMetrics,
  BlueskyPostInput,
  BlueskyPostRecord,
  BlueskyRefreshMetricsOptions,
  BlueskyRefreshMetricsResult,
  BlueskySearchOptions,
  BlueskyStrongRef,
  BlueskySyncOptions,
  BlueskySyncResult,
  BlueskyThreadOptions,
} from "./types.ts";
import { validateBlueskyPost } from "./validate.ts";

const DEFAULT_ENTRYWAY = "https://bsky.social";
const DEFAULT_PUBLIC_API = "https://public.api.bsky.app";
const DEFAULT_VIDEO_SERVICE = "https://video.bsky.app";
const DEFAULT_PLC_DIRECTORY = "https://plc.directory";

function mimeForImagePath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "image/jpeg";
}

function extForMime(mime: string): string {
  const clean = mime.toLowerCase().split(";")[0]?.trim() ?? "";
  if (clean === "image/png") return "png";
  if (clean === "image/webp") return "webp";
  if (clean === "image/gif") return "gif";
  if (clean === "video/mp4") return "mp4";
  return "jpg";
}

function extractMediaFromRecord(record: Record<string, unknown>): BlueskyMediaRecord[] {
  const out: BlueskyMediaRecord[] = [];
  const embed = record["embed"] as Record<string, unknown> | undefined;
  if (!embed) return out;
  const target =
    embed["$type"] === "app.bsky.embed.recordWithMedia"
      ? (embed["media"] as Record<string, unknown> | undefined)
      : embed;
  if (!target) return out;

  const type = target["$type"];
  if (type === "app.bsky.embed.images" && Array.isArray(target["images"])) {
    for (const img of target["images"] as Array<Record<string, unknown>>) {
      const blob = img["image"] as BlueskyBlobRef | undefined;
      const cid = blob?.ref?.$link;
      if (!cid) continue;
      out.push({
        cid,
        kind: "image",
        mimeType: blob.mimeType || "image/jpeg",
        size: blob.size || 0,
        ...(typeof img["alt"] === "string" ? { alt: img["alt"] } : {}),
        ...(img["aspectRatio"] && typeof img["aspectRatio"] === "object"
          ? { aspectRatio: img["aspectRatio"] as { width: number; height: number } }
          : {}),
      });
    }
  } else if (type === "app.bsky.embed.video") {
    const blob = target["video"] as BlueskyBlobRef | undefined;
    const cid = blob?.ref?.$link;
    if (cid) {
      out.push({
        cid,
        kind: "video",
        mimeType: blob.mimeType || "video/mp4",
        size: blob.size || 0,
        ...(typeof target["alt"] === "string" ? { alt: target["alt"] } : {}),
        ...(target["aspectRatio"] && typeof target["aspectRatio"] === "object"
          ? { aspectRatio: target["aspectRatio"] as { width: number; height: number } }
          : {}),
      });
    }
  } else if (type === "app.bsky.embed.external") {
    const extObj = target["external"] as Record<string, unknown> | undefined;
    const thumb = extObj?.["thumb"] as BlueskyBlobRef | undefined;
    const cid = thumb?.ref?.$link;
    if (cid) {
      out.push({
        cid,
        kind: "image",
        mimeType: thumb.mimeType || "image/jpeg",
        size: thumb.size || 0,
      });
    }
  }
  return out;
}

function normalizeRawRepoPost(
  uri: string,
  cid: string,
  record: Record<string, unknown>,
  handleHint?: string,
): BlueskyPostRecord {
  const parsed = parseAtUri(uri);
  const media = extractMediaFromRecord(record);
  const replyRaw = record["reply"] as { root?: BlueskyStrongRef; parent?: BlueskyStrongRef } | undefined;

  return {
    uri,
    cid,
    rkey: parsed.rkey,
    ...(handleHint ? { url: `https://bsky.app/profile/${handleHint}/post/${parsed.rkey}` } : {}),
    text: typeof record["text"] === "string" ? record["text"] : "",
    createdAt: normalizeUtcTimestamp(record["createdAt"]),
    ...(Array.isArray(record["langs"]) ? { langs: record["langs"] as string[] } : {}),
    ...(Array.isArray(record["tags"]) ? { tags: record["tags"] as string[] } : {}),
    ...(Array.isArray(record["facets"]) ? { facets: record["facets"] as BlueskyPostRecord["facets"] } : {}),
    ...(replyRaw?.root && replyRaw?.parent ? { reply: { root: replyRaw.root, parent: replyRaw.parent } } : {}),
    ...(media.length > 0 ? { media } : {}),
    rawRecord: record,
  };
}

function normalizePostView(view: Record<string, unknown>): BlueskyPostRecord {
  const uri = String(view["uri"] ?? "");
  const cid = String(view["cid"] ?? "");
  const author = view["author"] as Record<string, unknown> | undefined;
  const handle = typeof author?.["handle"] === "string" ? author["handle"] : undefined;
  const record = (view["record"] as Record<string, unknown> | undefined) ?? {};
  const base = normalizeRawRepoPost(uri, cid, record, handle);
  const metrics: BlueskyMetrics = {
    likeCount: Number(view["likeCount"] ?? 0),
    repostCount: Number(view["repostCount"] ?? 0),
    replyCount: Number(view["replyCount"] ?? 0),
    quoteCount: Number(view["quoteCount"] ?? 0),
    ...(view["bookmarkCount"] !== undefined ? { bookmarkCount: Number(view["bookmarkCount"]) } : {}),
  };
  return { ...base, metrics };
}

function classifyBskyError(
  status: number,
  data: unknown,
  secrets: readonly string[],
  rateLimit?: BlueskyFeedResult["rateLimit"],
): PubKitError {
  const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : undefined;
  const errName = typeof obj?.["error"] === "string" ? obj["error"] : "";
  const rawMsg = typeof obj?.["message"] === "string" ? obj["message"] : `HTTP ${status}`;
  const msg = redactString(rawMsg, secrets);

  if (status === 401 || errName === "AuthenticationRequired" || errName === "ExpiredToken" || errName === "InvalidToken") {
    return new PubKitError("auth.failed", `Bluesky auth failed (${status} ${errName}): ${msg}`, {
      httpStatus: status,
      rateLimit,
    });
  }
  if (status === 429 || errName === "RateLimitExceeded") {
    return new PubKitError("api.rateLimited", `Bluesky rate limit reached (429): ${msg}`, {
      httpStatus: status,
      rateLimit,
    });
  }
  if (status === 404 || errName === "RecordNotFound") {
    return new PubKitError("api.notFound", `Bluesky record not found (404): ${msg}`, {
      httpStatus: status,
      rateLimit,
    });
  }
  return new PubKitError("api.http", `Bluesky API error (${status} ${errName}): ${msg}`, {
    httpStatus: status,
    rateLimit,
  });
}

export class BlueskyClient {
  private readonly credentials: BlueskyClientOptions["credentials"];
  private readonly entrywayUrl: string;
  private readonly publicApiUrl: string;
  private readonly videoServiceUrl: string;
  private readonly plcDirectoryUrl: string;
  private readonly http: HttpTransport;
  private readonly sessionStore: SessionStore;
  private readonly logger?: BlueskyClientOptions["logger"];
  private readonly uploadTimeoutMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private resolvedIdentity: ResolvedIdentity | null = null;

  constructor(options: BlueskyClientOptions) {
    this.credentials = options.credentials;
    this.entrywayUrl = (options.entrywayUrl ?? DEFAULT_ENTRYWAY).replace(/\/+$/, "");
    this.publicApiUrl = (options.publicApiUrl ?? DEFAULT_PUBLIC_API).replace(/\/+$/, "");
    this.videoServiceUrl = (options.videoServiceUrl ?? DEFAULT_VIDEO_SERVICE).replace(/\/+$/, "");
    this.plcDirectoryUrl = (options.plcDirectoryUrl ?? DEFAULT_PLC_DIRECTORY).replace(/\/+$/, "");
    this.logger = options.logger;
    this.uploadTimeoutMs = options.timeoutMs ?? 300_000;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    const secrets = collectCredentialSecrets(options.credentials);
    options.logger?.addSecrets(secrets);
    this.http = new HttpTransport({
      fetch: options.fetch,
      defaultTimeoutMs: options.timeoutMs,
      logger: options.logger,
      secrets,
      now: this.now,
    });
    this.sessionStore = options.sessionStore ?? new SessionStore({ platform: "bluesky", now: this.now });
  }

  validatePost(input: BlueskyPostInput, options?: { checkFiles?: boolean }): ValidationResult {
    return validateBlueskyPost(input, options);
  }

  validateThread(items: readonly BlueskyPostInput[], options?: { checkFiles?: boolean }): {
    valid: boolean;
    results: ValidationResult[];
  } {
    if (items.length === 0) {
      throw new PubKitError("args.invalid", "Thread requires at least one post item.");
    }
    const placeholderRef: BlueskyStrongRef = {
      uri: "at://did:plc:placeholder/app.bsky.feed.post/placeholder",
      cid: "bafyplaceholder",
    };
    // Validate reply items >= 1 WITH synthetic reply so root-only `threadgate` fails preflight before item 0 posts (P3).
    const results = items.map((item, idx) =>
      validateBlueskyPost(
        idx === 0 ? item : { ...item, reply: item.reply ?? { root: placeholderRef, parent: placeholderRef } },
        options,
      ),
    );
    return { valid: results.every((r) => r.valid), results };
  }

  async resolveHandle(handle: string, signal?: AbortSignal): Promise<string> {
    return resolveHandleToDid(handle, this.http, this.publicApiUrl, signal);
  }

  /**
   * Resolves account DID + HTTPS PDS endpoint, preferring permanent `did` over `handle`.
   * Cross-checks `alsoKnownAs` when resolving from an unpinned handle (S3) and resolves the
   * real shard PDS even if credentials specified the `bsky.social` entryway (P18).
   */
  async resolveIdentity(signal?: AbortSignal): Promise<ResolvedIdentity> {
    if (this.resolvedIdentity) return this.resolvedIdentity;

    const acc = this.credentials.account;
    const pinnedDid = acc.did;
    const did = pinnedDid ?? (await resolveHandleToDid(acc.handle!, this.http, this.publicApiUrl, signal));
    let pdsEndpoint = acc.pdsEndpoint ? assertHttpsPdsEndpoint(acc.pdsEndpoint) : undefined;
    let handle = acc.handle ?? did;

    const mustVerifyHandle = !pinnedDid && Boolean(acc.handle);
    if (!pdsEndpoint || isBlueskyEntrywayHost(pdsEndpoint) || mustVerifyHandle) {
      const doc = await resolveDidDocument(did, this.http, this.plcDirectoryUrl, signal);
      if (mustVerifyHandle) {
        const expectedAka = `at://${acc.handle!.replace(/^@/, "").trim().toLowerCase()}`;
        const matches = doc.alsoKnownAs.some((entry) => entry.toLowerCase() === expectedAka);
        if (!matches) {
          throw new PubKitError(
            "auth.failed",
            `Bluesky DID document for "${did}" does not confirm handle "${acc.handle}"; pin account.did in credentials to prevent credential phishing.`,
          );
        }
      }
      if (!pdsEndpoint || isBlueskyEntrywayHost(pdsEndpoint)) {
        pdsEndpoint = doc.pdsEndpoint;
      }
      if (doc.handle) handle = doc.handle;
    }

    this.sessionStore.setBinding({ accountId: did, endpoint: pdsEndpoint });
    this.resolvedIdentity = { did, handle, pdsEndpoint };
    return this.resolvedIdentity;
  }

  private isSessionFresh(session: StoredSessionRecord | null): boolean {
    if (!session?.accessToken) return false;
    const expMs = session.expiresAt ? Date.parse(session.expiresAt) : decodeJwtExpMs(session.accessToken);
    if (session.expiresAt && !Number.isFinite(expMs)) return false;
    if (expMs === null || !Number.isFinite(expMs)) return true;
    return expMs - this.now() > 120_000;
  }

  async ensureSession(signal?: AbortSignal): Promise<StoredSessionRecord> {
    const identity = await this.resolveIdentity(signal);
    const authHost = isBlueskyHostedPds(identity.pdsEndpoint) ? this.entrywayUrl : identity.pdsEndpoint;

    const session = await this.sessionStore.ensureSession(
      (s) => this.isSessionFresh(s),
      async (current) => {
        if (current?.refreshToken) {
          const refHost = current.endpoint && !isBlueskyHostedPds(current.endpoint) ? current.endpoint : authHost;
          const refRes = await this.http.requestJson<Record<string, unknown>>(
            `${refHost}/xrpc/com.atproto.server.refreshSession`,
            {
              method: "POST",
              headers: { Authorization: `Bearer ${current.refreshToken}` },
              // Do not cancel mid single-use refresh rotation.
            },
          );
          if (refRes.status >= 200 && refRes.status < 300 && typeof refRes.data?.["accessJwt"] === "string") {
            const accessJwt = refRes.data["accessJwt"];
            const refreshJwt =
              typeof refRes.data["refreshJwt"] === "string" ? refRes.data["refreshJwt"] : current.refreshToken;
            const expMs = decodeJwtExpMs(accessJwt);
            this.http.addSecrets([accessJwt, refreshJwt]);
            return {
              format: SESSION_FORMAT,
              platform: "bluesky",
              accountId: String(refRes.data["did"] ?? identity.did),
              accessToken: accessJwt,
              refreshToken: refreshJwt,
              issuedAt: new Date(this.now()).toISOString(),
              ...(expMs ? { expiresAt: new Date(expMs).toISOString() } : {}),
              endpoint: identity.pdsEndpoint,
            };
          }
          // Only fall back to createSession on auth rejection (400/401); propagate 429/5xx without burning login quota (P11).
          if (refRes.status === 429 || refRes.status >= 500) {
            throw classifyBskyError(refRes.status, refRes.data, this.http.getSecrets(), refRes.rateLimit);
          }
        }

        const appPassword = this.credentials.auth?.appPassword;
        if (!appPassword) {
          throw new PubKitError(
            "auth.missing",
            "Bluesky write/authenticated calls require auth.appPassword in credentials file.",
          );
        }

        // Prevent sending appPassword to an arbitrary custom PDS on handle-only (or bsky.social entryway-only) credentials (#15).
        const hasPinnedIdentity = Boolean(
          this.credentials.account.did ||
            (this.credentials.account.pdsEndpoint && !isBlueskyEntrywayHost(this.credentials.account.pdsEndpoint)),
        );
        if (!hasPinnedIdentity && !isBlueskyHostedPds(identity.pdsEndpoint)) {
          throw new PubKitError(
            "auth.failed",
            `Refusing to send appPassword to custom PDS "${identity.pdsEndpoint}" for unpinned handle-only credentials; pin account.did or account.pdsEndpoint in credentials.`,
          );
        }

        const createRes = await this.http.requestJson<Record<string, unknown>>(
          `${authHost}/xrpc/com.atproto.server.createSession`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              identifier: identity.did || identity.handle,
              password: appPassword,
            }),
            signal,
          },
        );
        if (createRes.status < 200 || createRes.status >= 300 || typeof createRes.data?.["accessJwt"] !== "string") {
          throw classifyBskyError(createRes.status, createRes.data, this.http.getSecrets(), createRes.rateLimit);
        }

        const accessJwt = createRes.data["accessJwt"];
        const refreshJwt = typeof createRes.data["refreshJwt"] === "string" ? createRes.data["refreshJwt"] : undefined;
        const expMs = decodeJwtExpMs(accessJwt);
        this.http.addSecrets([accessJwt, ...(refreshJwt ? [refreshJwt] : [])]);

        return {
          format: SESSION_FORMAT,
          platform: "bluesky",
          accountId: String(createRes.data["did"] ?? identity.did),
          accessToken: accessJwt,
          refreshToken: refreshJwt,
          issuedAt: new Date(this.now()).toISOString(),
          ...(expMs ? { expiresAt: new Date(expMs).toISOString() } : {}),
          endpoint: identity.pdsEndpoint,
        };
      },
      signal,
    );
    this.http.addSecrets([session.accessToken, ...(session.refreshToken ? [session.refreshToken] : [])]);
    return session;
  }

  private async xrpc<T>(
    method: "GET" | "POST",
    host: string,
    nsid: string,
    options: {
      query?: URLSearchParams;
      body?: Record<string, unknown> | Buffer | ReadableStream;
      contentType?: string;
      bearer?: string;
      extraHeaders?: Record<string, string>;
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ data: T; rateLimit?: BlueskyFeedResult["rateLimit"] }> {
    const qs = options.query ? `?${options.query.toString()}` : "";
    const url = `${host}/xrpc/${nsid}${qs}`;
    const headers: Record<string, string> = { ...(options.extraHeaders ?? {}) };
    if (options.bearer) headers["Authorization"] = `Bearer ${options.bearer}`;
    let payload: RequestInit["body"];
    if (options.body instanceof Buffer || options.body instanceof ReadableStream) {
      payload = options.body;
      if (options.contentType) headers["Content-Type"] = options.contentType;
    } else if (options.body !== undefined) {
      headers["Content-Type"] = options.contentType ?? "application/json";
      payload = JSON.stringify(options.body);
    }

    const res = await this.http.requestJson<T>(url, {
      method,
      headers,
      body: payload,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
    if (res.status < 200 || res.status >= 300) {
      throw classifyBskyError(res.status, res.data, this.http.getSecrets(), res.rateLimit);
    }
    return { data: res.data, rateLimit: res.rateLimit };
  }

  private async uploadBlob(bytes: Buffer, mimeType: string, signal?: AbortSignal): Promise<BlueskyBlobRef> {
    const identity = await this.resolveIdentity(signal);
    const session = await this.ensureSession(signal);
    const { data } = await this.xrpc<{ blob?: BlueskyBlobRef }>("POST", identity.pdsEndpoint, "com.atproto.repo.uploadBlob", {
      bearer: session.accessToken,
      contentType: mimeType,
      body: bytes,
      signal,
    });
    if (!data?.blob) {
      throw new PubKitError("api.http", "Bluesky uploadBlob response missing blob.");
    }
    return data.blob;
  }

  /**
   * 5-step Bluesky video upload chain via `video.bsky.app`:
   * - Streams video from disk (no 300 MB RAM buffer, P4)
   * - Handles HTTP 409 `already_exists` returning existing `jobId` (P4)
   * - Uses exact `getServiceAuth` quirk (`aud: did:web:<USER_PDS_HOST>`, `lxm: com.atproto.repo.uploadBlob`)
   */
  private async uploadVideo(filePath: string, signal?: AbortSignal): Promise<BlueskyBlobRef> {
    const identity = await this.resolveIdentity(signal);
    const session = await this.ensureSession(signal);
    const pdsHost = new URL(identity.pdsEndpoint).hostname;
    const exp = Math.floor(this.now() / 1000) + 30 * 60;

    const authQuery = new URLSearchParams({
      aud: `did:web:${pdsHost}`,
      lxm: "com.atproto.repo.uploadBlob",
      exp: String(exp),
    });
    const { data: authData } = await this.xrpc<{ token?: string }>(
      "GET",
      identity.pdsEndpoint,
      "com.atproto.server.getServiceAuth",
      { query: authQuery, bearer: session.accessToken, signal },
    );
    if (!authData?.token) {
      throw new PubKitError("auth.failed", "Bluesky getServiceAuth response missing token.");
    }

    const fileInfo = await stat(filePath);
    const streamBody = Readable.toWeb(createReadStream(filePath)) as ReadableStream;
    const uploadUrl = `${this.videoServiceUrl}/xrpc/app.bsky.video.uploadVideo?did=${encodeURIComponent(identity.did)}&name=${encodeURIComponent(path.basename(filePath))}`;
    const upRes = await this.http.requestJson<Record<string, unknown>>(uploadUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${authData.token}`,
        "Content-Type": "video/mp4",
        "Content-Length": String(fileInfo.size),
      },
      body: streamBody,
      timeoutMs: this.uploadTimeoutMs,
      signal,
    });

    const jobId = String(
      upRes.data?.["jobId"] ?? (upRes.data?.["jobStatus"] as Record<string, unknown> | undefined)?.["jobId"] ?? "",
    );
    const isAlreadyExists = upRes.status === 409 && jobId.length > 0;
    if (!isAlreadyExists && (upRes.status < 200 || upRes.status >= 300)) {
      throw classifyBskyError(upRes.status, upRes.data, this.http.getSecrets(), upRes.rateLimit);
    }
    if (!jobId) {
      throw new PubKitError("media.processingFailed", "Bluesky uploadVideo response missing jobId.");
    }

    // Poll getJobStatus with tolerance for isolated transient 5xx/network blips (P25)
    let consecutivePollErrors = 0;
    for (let poll = 0; poll < 150; poll += 1) {
      try {
        const { data: stData } = await this.xrpc<{ jobStatus?: Record<string, unknown> }>(
          "GET",
          this.videoServiceUrl,
          "app.bsky.video.getJobStatus",
          { query: new URLSearchParams({ jobId }), signal },
        );
        consecutivePollErrors = 0;
        const js = stData?.jobStatus;
        const state = String(js?.["state"] ?? "");
        if (state === "JOB_STATE_COMPLETED" && js?.["blob"]) {
          return js["blob"] as BlueskyBlobRef;
        }
        if (state === "JOB_STATE_FAILED") {
          throw new PubKitError(
            "media.processingFailed",
            `Bluesky video transcoding failed (${jobId}): ${String(js?.["message"] ?? js?.["error"] ?? "unknown")}`,
          );
        }
      } catch (err) {
        const transient =
          isPubKitError(err) &&
          (err.code === "api.network" ||
            err.code === "api.timeout" ||
            (err.code === "api.http" && (err.httpStatus ?? 0) >= 500));
        if (!transient || consecutivePollErrors >= 2) throw err;
        consecutivePollErrors += 1;
      }
      await this.sleep(2_000, signal);
    }

    throw new PubKitError("api.timeout", `Timed out waiting for Bluesky video job ${jobId}.`);
  }

  async post(input: BlueskyPostInput, signal?: AbortSignal): Promise<BlueskyPostRecord> {
    const check = validateBlueskyPost(input, { checkFiles: true });
    if (!check.valid) {
      const msg = check.issues
        .filter((i) => i.severity === "error")
        .map((i) => i.message)
        .join("; ");
      throw new PubKitError("validation.failed", `Bluesky post validation failed: ${msg}`, {
        details: { issues: check.issues },
      });
    }

    const identity = await this.resolveIdentity(signal);
    const session = await this.ensureSession(signal);
    const text = check.normalizedText!;
    const createdAt = input.createdAt ?? new Date(this.now()).toISOString();

    let facets = input.facets;
    if (!facets && (input.autoFacets ?? true)) {
      const detected = await detectBlueskyFacets(text, async (h) => {
        try {
          return await this.resolveHandle(h, signal);
        } catch (err) {
          // Only skip genuinely non-existent handles; propagate transient 429/5xx/timeouts (P16).
          if (isPubKitError(err) && err.code === "api.notFound") return null;
          throw err;
        }
      });
      if (detected.length > 0) facets = detected;
    }

    let mediaEmbed: Record<string, unknown> | undefined;
    if (input.images && input.images.length > 0) {
      const uploadedImages: Array<Record<string, unknown>> = [];
      for (const img of input.images) {
        const bytes = await readFile(img.path);
        const blob = await this.uploadBlob(bytes, mimeForImagePath(img.path), signal);
        uploadedImages.push({
          alt: img.alt,
          image: blob,
          ...(img.aspectRatio ? { aspectRatio: img.aspectRatio } : {}),
        });
      }
      mediaEmbed = { $type: "app.bsky.embed.images", images: uploadedImages };
    } else if (input.video) {
      const videoBlob = await this.uploadVideo(input.video.path, signal);
      const captions: Array<{ lang: string; file: BlueskyBlobRef }> = [];
      if (input.video.captions) {
        for (const cap of input.video.captions) {
          const capBytes = await readFile(cap.path);
          const capBlob = await this.uploadBlob(capBytes, "text/vtt", signal);
          captions.push({ lang: cap.lang, file: capBlob });
        }
      }
      mediaEmbed = {
        $type: "app.bsky.embed.video",
        video: videoBlob,
        ...(input.video.alt ? { alt: input.video.alt } : {}),
        ...(input.video.aspectRatio ? { aspectRatio: input.video.aspectRatio } : {}),
        ...(captions.length > 0 ? { captions } : {}),
      };
    } else if (input.external) {
      let thumb: BlueskyBlobRef | undefined;
      if (input.external.thumbPath) {
        const thumbBytes = await readFile(input.external.thumbPath);
        thumb = await this.uploadBlob(thumbBytes, mimeForImagePath(input.external.thumbPath), signal);
      }
      mediaEmbed = {
        $type: "app.bsky.embed.external",
        external: {
          uri: input.external.uri,
          title: input.external.title,
          description: input.external.description,
          ...(thumb ? { thumb } : {}),
        },
      };
    }

    let embed: Record<string, unknown> | undefined;
    if (input.quote && mediaEmbed) {
      embed = {
        $type: "app.bsky.embed.recordWithMedia",
        record: { $type: "app.bsky.embed.record", record: input.quote },
        media: mediaEmbed,
      };
    } else if (input.quote) {
      embed = { $type: "app.bsky.embed.record", record: input.quote };
    } else if (mediaEmbed) {
      embed = mediaEmbed;
    }

    const postRecord: Record<string, unknown> = {
      $type: "app.bsky.feed.post",
      text,
      createdAt,
      ...(facets && facets.length > 0 ? { facets } : {}),
      ...(input.langs && input.langs.length > 0 ? { langs: input.langs } : {}),
      ...(input.tags && input.tags.length > 0 ? { tags: input.tags } : {}),
      ...(input.labels && input.labels.length > 0
        ? {
            labels: {
              $type: "com.atproto.label.defs#selfLabels",
              values: input.labels.map((val) => ({ val })),
            },
          }
        : {}),
      ...(input.reply ? { reply: input.reply } : {}),
      ...(embed ? { embed } : {}),
    };

    if (input.rkey !== undefined && !/^[a-zA-Z0-9._:~-]{1,512}$/.test(input.rkey)) {
      throw new PubKitError("args.invalid", `Invalid Bluesky rkey "${input.rkey}".`);
    }
    const rkey = input.rkey ?? generateTid(this.now());
    const postUri = `at://${identity.did}/app.bsky.feed.post/${rkey}`;

    const attachRkeyOnAmbiguousError = (err: unknown): never => {
      if (
        isPubKitError(err) &&
        (err.code === "api.timeout" || err.code === "api.network" || (err.code === "api.http" && (err.httpStatus ?? 0) >= 500))
      ) {
        throw new PubKitError(err.code, err.message, {
          httpStatus: err.httpStatus,
          rateLimit: err.rateLimit,
          cause: err,
          details: { ...(err.details ?? {}), rkey, postUri },
        });
      }
      throw err;
    };

    if (input.threadgate || input.postgate) {
      const writes: Array<Record<string, unknown>> = [
        {
          $type: "com.atproto.repo.applyWrites#create",
          collection: "app.bsky.feed.post",
          rkey,
          value: postRecord,
        },
      ];
      if (input.threadgate) {
        writes.push({
          $type: "com.atproto.repo.applyWrites#create",
          collection: "app.bsky.feed.threadgate",
          rkey,
          value: {
            $type: "app.bsky.feed.threadgate",
            post: postUri,
            createdAt,
            ...(input.threadgate.allow !== undefined ? { allow: input.threadgate.allow } : {}),
            ...(input.threadgate.hiddenReplies ? { hiddenReplies: input.threadgate.hiddenReplies } : {}),
          },
        });
      }
      if (input.postgate) {
        writes.push({
          $type: "com.atproto.repo.applyWrites#create",
          collection: "app.bsky.feed.postgate",
          rkey,
          value: {
            $type: "app.bsky.feed.postgate",
            post: postUri,
            createdAt,
            ...(input.postgate.disableQuotes
              ? { embeddingRules: [{ $type: "app.bsky.feed.postgate#disableRule" }] }
              : {}),
            ...(input.postgate.detachedEmbeddingUris
              ? { detachedEmbeddingUris: input.postgate.detachedEmbeddingUris }
              : {}),
          },
        });
      }

      const { data } = await this.xrpc<{ results?: Array<{ uri?: string; cid?: string }> }>(
        "POST",
        identity.pdsEndpoint,
        "com.atproto.repo.applyWrites",
        { bearer: session.accessToken, body: { repo: identity.did, writes }, signal },
      ).catch(attachRkeyOnAmbiguousError);
      const first = data?.results?.[0];
      const uri = first?.uri ?? postUri;
      const cid = first?.cid;
      if (!cid) {
        throw new PubKitError("api.http", `Bluesky applyWrites response missing CID for created post ${uri}.`, {
          details: { uri, rkey, postUri },
        });
      }
      this.logger?.info("bluesky.post.created", "Created Bluesky post atomically with gates", { uri });
      return normalizeRawRepoPost(uri, cid, postRecord, identity.handle);
    }

    // Pass client-generated or caller-supplied TID rkey so ambiguous timeout retries are idempotent/reconcilable (P25 + #18).
    const { data } = await this.xrpc<{ uri?: string; cid?: string }>(
      "POST",
      identity.pdsEndpoint,
      "com.atproto.repo.createRecord",
      {
        bearer: session.accessToken,
        body: {
          repo: identity.did,
          collection: "app.bsky.feed.post",
          rkey,
          record: postRecord,
        },
        signal,
      },
    ).catch(attachRkeyOnAmbiguousError);
    if (!data?.uri || !data?.cid) {
      throw new PubKitError("api.http", `Bluesky createRecord response missing uri/cid (expected ${postUri}).`, {
        details: { rkey, postUri },
      });
    }
    this.logger?.info("bluesky.post.created", "Created Bluesky post", { uri: data.uri });
    return normalizeRawRepoPost(data.uri, data.cid, postRecord, identity.handle);
  }

  async thread(
    items: readonly BlueskyPostInput[],
    options: BlueskyThreadOptions = {},
  ): Promise<ThreadReceipt<BlueskyPostRecord>> {
    const preflight = this.validateThread(items, { checkFiles: true });
    if (!preflight.valid) {
      const errors = preflight.results.flatMap((r, idx) =>
        r.issues.filter((i) => i.severity === "error").map((i) => `[item ${idx}] ${i.message}`),
      );
      throw new PubKitError(
        "validation.failed",
        `Bluesky thread validation failed before posting item 0: ${errors.join("; ")}`,
        { details: { results: preflight.results } },
      );
    }

    const delayMs = options.delayMs ?? 500;
    const completed: ThreadReceipt<BlueskyPostRecord>["completed"] = [];
    let rootRef: BlueskyStrongRef | undefined = items[0]!.reply?.root;
    let parentRef: BlueskyStrongRef | undefined = items[0]!.reply?.parent;

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const effective: BlueskyPostInput =
        i === 0 ? item : { ...item, reply: { root: rootRef!, parent: parentRef! } };

      try {
        if (i > 0 && delayMs > 0) {
          await this.sleep(delayMs, options.signal);
        }
        const created = await this.post(effective, options.signal);
        completed.push({ index: i, result: created });
        const ref: BlueskyStrongRef = { uri: created.uri, cid: created.cid };
        if (i === 0 && !rootRef) {
          rootRef = ref;
        }
        parentRef = ref;
      } catch (err) {
        const pkErr = err instanceof PubKitError ? err : new PubKitError("api.http", String(err));
        this.logger?.error(
          "bluesky.thread.failed",
          `Bluesky thread failed at item ${i} (${completed.length} already published)`,
          { failed_index: i, completed_count: completed.length, code: pkErr.code },
          pkErr,
        );
        return {
          ok: false,
          partial: completed.length > 0,
          completed,
          failedIndex: i,
          error: {
            code: pkErr.code,
            message: pkErr.message,
            ...(pkErr.httpStatus !== undefined ? { httpStatus: pkErr.httpStatus } : {}),
            ...(pkErr.rateLimit ? { rateLimit: pkErr.rateLimit } : {}),
          },
        };
      }
    }

    return { ok: true, partial: false, completed };
  }

  async repost(subject: BlueskyStrongRef, signal?: AbortSignal): Promise<BlueskyStrongRef> {
    const identity = await this.resolveIdentity(signal);
    const session = await this.ensureSession(signal);
    const { data } = await this.xrpc<{ uri?: string; cid?: string }>(
      "POST",
      identity.pdsEndpoint,
      "com.atproto.repo.createRecord",
      {
        bearer: session.accessToken,
        body: {
          repo: identity.did,
          collection: "app.bsky.feed.repost",
          record: {
            $type: "app.bsky.feed.repost",
            subject,
            createdAt: new Date(this.now()).toISOString(),
          },
        },
        signal,
      },
    );
    if (!data?.uri || !data?.cid) {
      throw new PubKitError("api.http", "Bluesky repost response missing uri/cid.");
    }
    return { uri: data.uri, cid: data.cid };
  }

  async delete(
    uriOrRkey: string,
    collection = "app.bsky.feed.post",
    signal?: AbortSignal,
  ): Promise<{ rkey: string; collection: string; deleted: boolean }> {
    const identity = await this.resolveIdentity(signal);
    const session = await this.ensureSession(signal);

    let targetCollection = collection;
    let rkey = uriOrRkey.trim();
    if (rkey.startsWith("at://")) {
      const parsed = parseAtUri(rkey);
      if (parsed.repo !== identity.did) {
        throw new PubKitError(
          "args.invalid",
          `Cannot delete AT-URI belonging to "${parsed.repo}" using account "${identity.did}".`,
        );
      }
      targetCollection = parsed.collection;
      rkey = parsed.rkey;
    }

    await this.xrpc("POST", identity.pdsEndpoint, "com.atproto.repo.deleteRecord", {
      bearer: session.accessToken,
      body: { repo: identity.did, collection: targetCollection, rkey },
      signal,
    });
    this.logger?.info("bluesky.record.deleted", "Deleted Bluesky record", { collection: targetCollection, rkey });
    return { rkey, collection: targetCollection, deleted: true };
  }

  async getPosts(uris: readonly string[], signal?: AbortSignal): Promise<BlueskyPostRecord[]> {
    const clean = [...new Set(uris.map((u) => u.trim()).filter((u) => u.length > 0))];
    if (clean.length === 0) {
      throw new PubKitError("args.invalid", "At least one AT-URI is required.");
    }

    let host = this.publicApiUrl;
    let bearer: string | undefined;
    if (this.credentials.auth?.appPassword) {
      const identity = await this.resolveIdentity(signal);
      const session = await this.ensureSession(signal);
      host = identity.pdsEndpoint;
      bearer = session.accessToken;
    }

    const out: BlueskyPostRecord[] = [];
    for (let i = 0; i < clean.length; i += 25) {
      const chunk = clean.slice(i, i + 25);
      const q = new URLSearchParams();
      for (const u of chunk) q.append("uris", u);
      const { data } = await this.xrpc<{ posts?: Array<Record<string, unknown>> }>(
        "GET",
        host,
        "app.bsky.feed.getPosts",
        { query: q, bearer, signal },
      );
      if (Array.isArray(data?.posts)) {
        for (const view of data.posts) out.push(normalizePostView(view));
      }
    }
    return out;
  }

  async listRepoRecords(
    collection = "app.bsky.feed.post",
    options: { maxPages?: number; maxItems?: number; cursor?: string; reverse?: boolean; signal?: AbortSignal } = {},
  ): Promise<BlueskyFeedResult> {
    const identity = await this.resolveIdentity(options.signal);
    const maxPages = options.maxPages ?? 10;
    const maxItems = options.maxItems ?? 500;
    let bearer: string | undefined;
    if (this.credentials.auth?.appPassword) {
      const session = await this.ensureSession(options.signal);
      bearer = session.accessToken;
    }

    const items: BlueskyPostRecord[] = [];
    const seen = new Set<string>();
    let cursor = options.cursor;
    let pagesFetched = 0;
    let hasMore = false;
    let lastRateLimit: BlueskyFeedResult["rateLimit"];

    while (pagesFetched < maxPages && items.length < maxItems) {
      const limit = Math.min(100, maxItems - items.length);
      const q = new URLSearchParams({ repo: identity.did, collection, limit: String(limit) });
      if (cursor) q.set("cursor", cursor);
      if (options.reverse) q.set("reverse", "true");

      const { data, rateLimit } = await this.xrpc<{
        records?: Array<{ uri: string; cid: string; value: Record<string, unknown> }>;
        cursor?: string;
      }>("GET", identity.pdsEndpoint, "com.atproto.repo.listRecords", { query: q, bearer, signal: options.signal });

      pagesFetched += 1;
      lastRateLimit = rateLimit;

      const recs = data?.records ?? [];
      for (const r of recs) {
        if (seen.has(r.uri)) continue;
        seen.add(r.uri);
        items.push(normalizeRawRepoPost(r.uri, r.cid, r.value, identity.handle));
        if (items.length >= maxItems) break;
      }

      if (!data?.cursor || recs.length === 0) {
        cursor = undefined;
        hasMore = false;
        break;
      }
      cursor = data.cursor;
      hasMore = true;
    }

    return { items, nextCursor: cursor ?? null, hasMore, pagesFetched, rateLimit: lastRateLimit };
  }

  async search(query: string, options: BlueskySearchOptions = {}): Promise<BlueskyFeedResult> {
    const clean = query.trim();
    if (!clean) throw new PubKitError("args.invalid", "Bluesky search query cannot be empty.");

    let host = this.publicApiUrl;
    let bearer: string | undefined;
    if (this.credentials.auth?.appPassword) {
      const identity = await this.resolveIdentity(options.signal);
      const session = await this.ensureSession(options.signal);
      host = identity.pdsEndpoint;
      bearer = session.accessToken;
    }

    const maxPages = options.maxPages ?? 3;
    const maxItems = options.maxItems ?? 50;
    const items: BlueskyPostRecord[] = [];
    const seen = new Set<string>();
    let cursor = options.cursor;
    let pagesFetched = 0;
    let hasMore = false;
    let lastRateLimit: BlueskyFeedResult["rateLimit"];

    while (pagesFetched < maxPages && items.length < maxItems) {
      const limit = Math.min(100, maxItems - items.length);
      const q = new URLSearchParams({ q: clean, limit: String(limit) });
      if (options.sort) q.set("sort", options.sort);
      if (options.since) q.set("since", options.since);
      if (options.until) q.set("until", options.until);
      if (options.author) q.set("author", options.author);
      if (options.lang) q.set("lang", options.lang);
      if (options.domain) q.set("domain", options.domain);
      if (options.tags) {
        for (const t of options.tags) q.append("tag", t.replace(/^#/, ""));
      }
      if (cursor) q.set("cursor", cursor);

      const { data, rateLimit } = await this.xrpc<{ posts?: Array<Record<string, unknown>>; cursor?: string }>(
        "GET",
        host,
        "app.bsky.feed.searchPosts",
        { query: q, bearer, signal: options.signal },
      );
      pagesFetched += 1;
      lastRateLimit = rateLimit;
      const posts = data?.posts ?? [];
      for (const p of posts) {
        const rec = normalizePostView(p);
        if (seen.has(rec.uri)) continue;
        seen.add(rec.uri);
        items.push(rec);
        if (items.length >= maxItems) break;
      }
      if (!data?.cursor || posts.length === 0) {
        cursor = undefined;
        hasMore = false;
        break;
      }
      cursor = data.cursor;
      hasMore = true;
    }

    return { items, nextCursor: cursor ?? null, hasMore, pagesFetched, rateLimit: lastRateLimit };
  }

  async getFeed(
    feedUrlOrAtUri: string,
    options: { maxPages?: number; maxItems?: number; cursor?: string; signal?: AbortSignal } = {},
  ): Promise<BlueskyFeedResult> {
    let feedUri = feedUrlOrAtUri.trim();
    const webMatch = /^https?:\/\/bsky\.app\/profile\/([^/]+)\/feed\/([^/?#]+)/i.exec(feedUri);
    if (webMatch) {
      const actor = decodeURIComponent(webMatch[1]!);
      const rkey = decodeURIComponent(webMatch[2]!);
      const did = actor.startsWith("did:") ? actor : await this.resolveHandle(actor, options.signal);
      feedUri = `at://${did}/app.bsky.feed.generator/${rkey}`;
    }
    return this.paginateAppViewFeed("app.bsky.feed.getFeed", "feed", feedUri, options);
  }

  async getListFeed(
    listAtUri: string,
    options: { maxPages?: number; maxItems?: number; cursor?: string; signal?: AbortSignal } = {},
  ): Promise<BlueskyFeedResult> {
    return this.paginateAppViewFeed("app.bsky.feed.getListFeed", "list", listAtUri.trim(), options);
  }

  private async paginateAppViewFeed(
    nsid: string,
    paramName: string,
    paramValue: string,
    options: { maxPages?: number; maxItems?: number; cursor?: string; signal?: AbortSignal },
  ): Promise<BlueskyFeedResult> {
    let host = this.publicApiUrl;
    let bearer: string | undefined;
    if (this.credentials.auth?.appPassword) {
      const identity = await this.resolveIdentity(options.signal);
      const session = await this.ensureSession(options.signal);
      host = identity.pdsEndpoint;
      bearer = session.accessToken;
    }

    const maxPages = options.maxPages ?? 3;
    const maxItems = options.maxItems ?? 50;
    const items: BlueskyPostRecord[] = [];
    const seen = new Set<string>();
    let cursor = options.cursor;
    let pagesFetched = 0;
    let hasMore = false;
    let lastRateLimit: BlueskyFeedResult["rateLimit"];

    while (pagesFetched < maxPages && items.length < maxItems) {
      const limit = Math.min(100, maxItems - items.length);
      const q = new URLSearchParams({ [paramName]: paramValue, limit: String(limit) });
      if (cursor) q.set("cursor", cursor);
      const { data, rateLimit } = await this.xrpc<{
        feed?: Array<{ post: Record<string, unknown> }>;
        cursor?: string;
      }>("GET", host, nsid, { query: q, bearer, signal: options.signal });
      pagesFetched += 1;
      lastRateLimit = rateLimit;
      const feed = data?.feed ?? [];
      for (const entry of feed) {
        if (!entry.post) continue;
        const rec = normalizePostView(entry.post);
        if (seen.has(rec.uri)) continue;
        seen.add(rec.uri);
        items.push(rec);
        if (items.length >= maxItems) break;
      }
      if (!data?.cursor || feed.length === 0) {
        cursor = undefined;
        hasMore = false;
        break;
      }
      cursor = data.cursor;
      hasMore = true;
    }

    return { items, nextCursor: cursor ?? null, hasMore, pagesFetched, rateLimit: lastRateLimit };
  }

  async sync(storageInput: StorageLayout, options: BlueskySyncOptions = {}): Promise<BlueskySyncResult> {
    const identity = await this.resolveIdentity(options.signal);
    const collection = options.collection ?? "app.bsky.feed.post";
    const scope = collection === "app.bsky.feed.post" ? undefined : collection;
    const fullSync = options.fullSync ?? false;
    const refreshExisting = options.refreshExisting ?? false;

    const metricsByUri = new Map<string, BlueskyMetrics>();

    return runArchiveSync<BlueskyPostRecord>({
      platform: "bluesky",
      accountId: identity.did,
      scope,
      storageInput,
      fullSync,
      refreshExisting,
      downloadMedia: options.downloadMedia,
      now: this.now,
      signal: options.signal,
      fetchItems: async ({ existingState }) => {
        const listed = await this.listRepoRecords(collection, {
          maxPages: options.maxPages ?? (fullSync ? 100 : 10),
          maxItems: options.maxItems ?? (fullSync ? 10_000 : 500),
          signal: options.signal,
        });

        if ((options.hydrateMetrics ?? false) && collection === "app.bsky.feed.post") {
          const targets = listed.items.filter((t) => refreshExisting || !existingState?.knownIds.includes(t.rkey));
          if (targets.length > 0) {
            const views = await this.getPosts(
              targets.map((t) => t.uri),
              options.signal,
            );
            for (const v of views) {
              if (v.metrics) metricsByUri.set(v.uri, v.metrics);
            }
          }
        }

        return {
          items: listed.items,
          pagesFetched: listed.pagesFetched,
          hasMore: listed.hasMore,
          nextCursor: listed.nextCursor,
        };
      },
      getId: (item) => item.rkey,
      getCreatedAt: (item) => item.createdAt,
      prepareItem: async ({ item, existingPost, existingMeta, layout, wantMedia }) => {
        const existingMedia = (existingMeta?.["media"] ?? existingPost?.["media"]) as
          | Record<string, unknown>[]
          | undefined;
        let media = item.media;
        let mediaDownloaded = 0;
        let mediaSkipped = 0;
        let mediaUnavailable = 0;
        let itemErrors: BlueskySyncResult["itemErrors"] = [];

        if (wantMedia && media && media.length > 0) {
          const archived = await archiveMediaList({
            postId: item.rkey,
            createdAt: item.createdAt,
            scope,
            items: media as unknown as Record<string, unknown>[],
            existingItems: existingMedia,
            layout,
            http: this.http,
            getDescriptor: (raw) => {
              const m = raw as unknown as BlueskyMediaRecord;
              return {
                id: m.cid,
                kind: m.kind,
                ext: extForMime(m.mimeType),
                downloadUrl: `${identity.pdsEndpoint}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(identity.did)}&cid=${encodeURIComponent(m.cid)}`,
                expectedBytes: m.size > 0 ? m.size : undefined,
              };
            },
            signal: options.signal,
          });
          media = archived.media as unknown as BlueskyMediaRecord[];
          mediaDownloaded = archived.downloaded;
          mediaSkipped = archived.skipped;
          mediaUnavailable = archived.unavailable;
          itemErrors = archived.errors;
        } else if (media && media.length > 0 && existingMedia && existingMedia.length > 0) {
          // Preserve archived localPath/sha256/bytes on --refresh-existing without media dirs (#4).
          media = mergeExistingMediaList(
            media as unknown as Record<string, unknown>[],
            existingMedia,
            (m) => String(m["cid"] ?? ""),
          ) as unknown as BlueskyMediaRecord[];
        }

        const prevMetaSource = existingMeta ?? existingPost;
        const metrics =
          metricsByUri.get(item.uri) ?? item.metrics ?? (prevMetaSource?.["metrics"] as BlueskyMetrics | undefined);

        const fullPost: BlueskyPostRecord = {
          ...item,
          ...(metrics ? { metrics } : {}),
          ...(media ? { media } : {}),
        };

        if (layout.metadataDir) {
          const { metrics: mStats, media: md, ...corePost } = fullPost;
          return {
            postObject: corePost as Record<string, unknown>,
            metaObject: {
              rkey: fullPost.rkey,
              uri: fullPost.uri,
              cid: fullPost.cid,
              ...(mStats ? { metrics: mStats } : {}),
              ...(md ? { media: md } : {}),
            },
            mediaDownloaded,
            mediaSkipped,
            mediaUnavailable,
            itemErrors,
          };
        }

        return {
          postObject: fullPost as unknown as Record<string, unknown>,
          mediaDownloaded,
          mediaSkipped,
          mediaUnavailable,
          itemErrors,
        };
      },
    });
  }

  async refreshMetrics(
    storageInput: StorageLayout,
    options: BlueskyRefreshMetricsOptions = {},
  ): Promise<BlueskyRefreshMetricsResult> {
    const layout = resolveStorageLayout(storageInput);
    const identity = await this.resolveIdentity(options.signal);
    const existingState = await readSyncState(layout.stateFile, {
      platform: "bluesky",
      accountId: identity.did,
    });

    let targetUris: string[];
    if (options.uris && options.uris.length > 0) {
      targetUris = options.uris;
    } else {
      const rkeys = filterRecentIdsBeforeFetch(
        existingState?.knownIds ?? [],
        options.recentDays,
        this.now(),
        existingState?.knownTimestamps,
      );
      targetUris = rkeys.map((rkey) => `at://${identity.did}/app.bsky.feed.post/${rkey}`);
    }

    if (targetUris.length === 0) {
      return { checked: 0, updated: 0, unchanged: 0, notFoundUris: [] };
    }

    const cutoffMs = options.recentDays !== undefined ? this.now() - options.recentDays * 24 * 60 * 60 * 1000 : null;
    const notFoundUris: string[] = [];
    let checked = 0;
    let updated = 0;
    let unchanged = 0;

    // Persist each 25-URI batch immediately so a late failure never discards earlier fetched chunks.
    for (let i = 0; i < targetUris.length; i += 25) {
      const chunkUris = targetUris.slice(i, i + 25);
      const views = await this.getPosts(chunkUris, options.signal);
      const byUri = new Map(views.map((v) => [v.uri, v]));
      for (const u of chunkUris) {
        if (!byUri.has(u)) notFoundUris.push(u);
      }

      for (const fresh of views) {
        if (cutoffMs !== null && fresh.createdAt) {
          const ms = Date.parse(fresh.createdAt);
          if (Number.isFinite(ms) && ms < cutoffMs) continue;
        }
        checked += 1;

        const wrote = await persistRefreshedMetrics({
          layout,
          id: fresh.rkey,
          createdAt: fresh.createdAt,
          metaPatch: {
            rkey: fresh.rkey,
            uri: fresh.uri,
            cid: fresh.cid,
            ...(fresh.metrics ? { metrics: fresh.metrics } : {}),
          },
          inlinePatch: fresh.metrics ? { metrics: fresh.metrics } : {},
          fallbackInlineBase: fresh as unknown as Record<string, unknown>,
        });
        if (wrote) updated += 1;
        else unchanged += 1;
      }
    }

    return { checked, updated, unchanged, notFoundUris };
  }
}

export function createBlueskyClient(options: BlueskyClientOptions): BlueskyClient {
  return new BlueskyClient(options);
}
