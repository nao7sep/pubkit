/**
 * Bluesky / AT Protocol client: DID/PDS discovery, lock-safe single-use JWT refresh,
 * rich-text facets, atomic post+gates via applyWrites, 3+ level self-reply threads,
 * 5-step video upload, authoritative PDS listRecords sync, lossless getBlob media archival,
 * and 25-URI batch metrics lookup.
 */

import { access, readFile } from "node:fs/promises";
import path from "node:path";
import {
  HttpTransport,
  PubKitError,
  SESSION_FORMAT,
  SYNC_STATE_FORMAT,
  SessionStore,
  collectCredentialSecrets,
  normalizeUtcTimestamp,
  orderOldestFirst,
  readSyncState,
  resolveMediaFilePath,
  resolveMetadataFilePath,
  resolvePostFilePath,
  resolveStorageLayout,
  throwIfAborted,
  updateUtcWatermark,
  writeCanonicalJsonIfChanged,
  writeSyncState,
  type StorageLayout,
  type StoredSessionRecord,
  type SyncState,
  type ThreadReceipt,
  type ValidationResult,
} from "../../core/index.ts";
import { detectBlueskyFacets } from "./facets.ts";
import {
  decodeJwtExpMs,
  generateTid,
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

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  throwIfAborted(signal);
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new PubKitError("cancelled", "Operation cancelled during wait.", { cause: signal?.reason }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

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
  if (clean === "text/vtt") return "vtt";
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

function classifyBskyError(status: number, data: unknown, rateLimit?: BlueskyFeedResult["rateLimit"]): PubKitError {
  const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : undefined;
  const errName = typeof obj?.["error"] === "string" ? obj["error"] : "";
  const msg = typeof obj?.["message"] === "string" ? obj["message"] : `HTTP ${status}`;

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
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.http = new HttpTransport({
      fetch: options.fetch,
      defaultTimeoutMs: options.timeoutMs,
      logger: options.logger,
      secrets: collectCredentialSecrets(options.credentials),
      now: this.now,
    });
    this.sessionStore = options.sessionStore ?? new SessionStore({ platform: "bluesky", now: this.now });
  }

  close(): void {
    // Pooled HTTP connections managed by Node's fetch dispatcher.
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
    const results = items.map((item) => validateBlueskyPost(item, options));
    return { valid: results.every((r) => r.valid), results };
  }

  async resolveHandle(handle: string, signal?: AbortSignal): Promise<string> {
    return resolveHandleToDid(handle, this.http, this.publicApiUrl, signal);
  }

  /**
   * Resolves account DID + PDS endpoint, always preferring permanent `did` over `handle`
   * when `did` is present so handle drift never breaks discovery.
   */
  async resolveIdentity(signal?: AbortSignal): Promise<ResolvedIdentity> {
    if (this.resolvedIdentity) return this.resolvedIdentity;

    const acc = this.credentials.account;
    const did = acc.did ?? (await resolveHandleToDid(acc.handle!, this.http, this.publicApiUrl, signal));
    let pdsEndpoint = acc.pdsEndpoint?.replace(/\/+$/, "");
    let handle = acc.handle ?? did;

    if (!pdsEndpoint) {
      const doc = await resolveDidDocument(did, this.http, this.plcDirectoryUrl, signal);
      pdsEndpoint = doc.pdsEndpoint;
      if (doc.handle) handle = doc.handle;
    }

    this.resolvedIdentity = { did, handle, pdsEndpoint };
    return this.resolvedIdentity;
  }

  private isSessionFresh(session: StoredSessionRecord | null): boolean {
    if (!session?.accessToken) return false;
    const expMs = session.expiresAt ? Date.parse(session.expiresAt) : decodeJwtExpMs(session.accessToken);
    if (expMs === null || !Number.isFinite(expMs)) return true;
    // Refresh proactively 2 minutes before ~2h accessJwt expiry.
    return expMs - this.now() > 120_000;
  }

  async ensureSession(signal?: AbortSignal): Promise<StoredSessionRecord> {
    const identity = await this.resolveIdentity(signal);
    const authHost = isBlueskyHostedPds(identity.pdsEndpoint) ? this.entrywayUrl : identity.pdsEndpoint;

    return this.sessionStore.ensureSession(
      (s) => this.isSessionFresh(s),
      async (current) => {
        // 1. Try single-use refreshSession when we have a refreshToken
        if (current?.refreshToken) {
          const refHost = current.endpoint && !isBlueskyHostedPds(current.endpoint) ? current.endpoint : authHost;
          const refRes = await this.http.requestJson<Record<string, unknown>>(
            `${refHost}/xrpc/com.atproto.server.refreshSession`,
            {
              method: "POST",
              headers: { Authorization: `Bearer ${current.refreshToken}` },
              signal,
            },
          );
          if (refRes.status >= 200 && refRes.status < 300 && typeof refRes.data?.["accessJwt"] === "string") {
            const accessJwt = refRes.data["accessJwt"];
            const refreshJwt =
              typeof refRes.data["refreshJwt"] === "string" ? refRes.data["refreshJwt"] : current.refreshToken;
            const expMs = decodeJwtExpMs(accessJwt);
            return {
              format: SESSION_FORMAT,
              platform: "bluesky",
              accountId: String(refRes.data["did"] ?? identity.did),
              accessToken: accessJwt,
              refreshToken: refreshJwt,
              issuedAt: new Date(this.now()).toISOString(),
              ...(expMs ? { expiresAt: new Date(expMs).toISOString() } : {}),
              endpoint: identity.pdsEndpoint,
              extra: { handle: String(refRes.data["handle"] ?? identity.handle) },
            };
          }
          // Fall through to createSession if refresh token expired/invalidated
        }

        // 2. Fallback to createSession using App Password
        const appPassword = this.credentials.auth?.appPassword;
        if (!appPassword) {
          throw new PubKitError(
            "auth.missing",
            "Bluesky write/authenticated calls require auth.appPassword in credentials file.",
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
          throw classifyBskyError(createRes.status, createRes.data, createRes.rateLimit);
        }

        const accessJwt = createRes.data["accessJwt"];
        const refreshJwt = typeof createRes.data["refreshJwt"] === "string" ? createRes.data["refreshJwt"] : undefined;
        const expMs = decodeJwtExpMs(accessJwt);

        return {
          format: SESSION_FORMAT,
          platform: "bluesky",
          accountId: String(createRes.data["did"] ?? identity.did),
          accessToken: accessJwt,
          refreshToken: refreshJwt,
          issuedAt: new Date(this.now()).toISOString(),
          ...(expMs ? { expiresAt: new Date(expMs).toISOString() } : {}),
          endpoint: identity.pdsEndpoint,
          extra: { handle: String(createRes.data["handle"] ?? identity.handle) },
        };
      },
      signal,
    );
  }

  private async uploadBlob(bytes: Uint8Array, mimeType: string, signal?: AbortSignal): Promise<BlueskyBlobRef> {
    const identity = await this.resolveIdentity(signal);
    const session = await this.ensureSession(signal);
    const res = await this.http.requestJson<{ blob?: BlueskyBlobRef }>(
      `${identity.pdsEndpoint}/xrpc/com.atproto.repo.uploadBlob`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.accessToken}`,
          "Content-Type": mimeType,
        },
        body: Buffer.from(bytes),
        signal,
      },
    );
    if (res.status < 200 || res.status >= 300 || !res.data?.blob) {
      throw classifyBskyError(res.status, res.data, res.rateLimit);
    }
    return res.data.blob;
  }

  /**
   * 5-step Bluesky video upload chain via `video.bsky.app`, honoring the exact
   * `getServiceAuth` quirk (`aud: did:web:<USER_PDS_HOST>`, `lxm: com.atproto.repo.uploadBlob`).
   */
  private async uploadVideo(filePath: string, signal?: AbortSignal): Promise<BlueskyBlobRef> {
    const identity = await this.resolveIdentity(signal);
    const session = await this.ensureSession(signal);
    const pdsHost = new URL(identity.pdsEndpoint).hostname;
    const exp = Math.floor(this.now() / 1000) + 30 * 60;

    // Step 1: Mint service auth JWT from user's PDS
    const authUrl = `${identity.pdsEndpoint}/xrpc/com.atproto.server.getServiceAuth?aud=${encodeURIComponent(`did:web:${pdsHost}`)}&lxm=${encodeURIComponent("com.atproto.repo.uploadBlob")}&exp=${exp}`;
    const authRes = await this.http.requestJson<{ token?: string }>(authUrl, {
      method: "GET",
      headers: { Authorization: `Bearer ${session.accessToken}` },
      signal,
    });
    if (authRes.status < 200 || authRes.status >= 300 || !authRes.data?.token) {
      throw classifyBskyError(authRes.status, authRes.data, authRes.rateLimit);
    }

    // Step 2: Upload video bytes to video.bsky.app
    const videoBytes = await readFile(filePath);
    const uploadUrl = `${this.videoServiceUrl}/xrpc/app.bsky.video.uploadVideo?did=${encodeURIComponent(identity.did)}&name=${encodeURIComponent(path.basename(filePath))}`;
    const upRes = await this.http.requestJson<Record<string, unknown>>(uploadUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${authRes.data.token}`,
        "Content-Type": "video/mp4",
        "Content-Length": String(videoBytes.byteLength),
      },
      body: videoBytes,
      timeoutMs: 180_000,
      signal,
    });
    if (upRes.status < 200 || upRes.status >= 300) {
      throw classifyBskyError(upRes.status, upRes.data, upRes.rateLimit);
    }

    const jobId = String(upRes.data?.["jobId"] ?? (upRes.data?.["jobStatus"] as Record<string, unknown> | undefined)?.["jobId"] ?? "");
    if (!jobId) {
      throw new PubKitError("media.processingFailed", "Bluesky uploadVideo response missing jobId.");
    }

    // Step 3: Poll getJobStatus until JOB_STATE_COMPLETED
    for (let poll = 0; poll < 90; poll += 1) {
      const stUrl = `${this.videoServiceUrl}/xrpc/app.bsky.video.getJobStatus?jobId=${encodeURIComponent(jobId)}`;
      const stRes = await this.http.requestJson<{ jobStatus?: Record<string, unknown> }>(stUrl, {
        method: "GET",
        signal,
      });
      if (stRes.status < 200 || stRes.status >= 300) {
        throw classifyBskyError(stRes.status, stRes.data, stRes.rateLimit);
      }
      const js = stRes.data?.jobStatus;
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
        } catch {
          return null;
        }
      });
      if (detected.length > 0) facets = detected;
    }

    // Build media embed if any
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

    // Use atomic `applyWrites` when threadgate or postgate is specified so there is zero unprotected window.
    if (input.threadgate || input.postgate) {
      const rkey = generateTid(this.now());
      const postUri = `at://${identity.did}/app.bsky.feed.post/${rkey}`;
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

      const res = await this.http.requestJson<{ results?: Array<{ uri?: string; cid?: string }> }>(
        `${identity.pdsEndpoint}/xrpc/com.atproto.repo.applyWrites`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${session.accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ repo: identity.did, writes }),
          signal,
        },
      );
      if (res.status < 200 || res.status >= 300) {
        throw classifyBskyError(res.status, res.data, res.rateLimit);
      }
      const first = res.data?.results?.[0];
      const uri = first?.uri ?? postUri;
      const cid = first?.cid ?? "";
      this.logger?.info("bluesky.post.created", "Created Bluesky post atomically with gates", { uri });
      return normalizeRawRepoPost(uri, cid, postRecord, identity.handle);
    }

    const res = await this.http.requestJson<{ uri?: string; cid?: string }>(
      `${identity.pdsEndpoint}/xrpc/com.atproto.repo.createRecord`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          repo: identity.did,
          collection: "app.bsky.feed.post",
          record: postRecord,
        }),
        signal,
      },
    );
    if (res.status < 200 || res.status >= 300 || !res.data?.uri || !res.data?.cid) {
      throw classifyBskyError(res.status, res.data, res.rateLimit);
    }
    this.logger?.info("bluesky.post.created", "Created Bluesky post", { uri: res.data.uri });
    return normalizeRawRepoPost(res.data.uri, res.data.cid, postRecord, identity.handle);
  }

  /**
   * Publishes a self-reply thread serially, preserving `reply.root = post[0]` across
   * posts 2..N while advancing `reply.parent = post[i-1]`. Pre-validates ALL items first.
   */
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
        const pkErr = err instanceof PubKitError ? err : new PubKitError("api.http", String(err), { cause: err });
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
    const res = await this.http.requestJson<{ uri?: string; cid?: string }>(
      `${identity.pdsEndpoint}/xrpc/com.atproto.repo.createRecord`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          repo: identity.did,
          collection: "app.bsky.feed.repost",
          record: {
            $type: "app.bsky.feed.repost",
            subject,
            createdAt: new Date(this.now()).toISOString(),
          },
        }),
        signal,
      },
    );
    if (res.status < 200 || res.status >= 300 || !res.data?.uri || !res.data?.cid) {
      throw classifyBskyError(res.status, res.data, res.rateLimit);
    }
    return { uri: res.data.uri, cid: res.data.cid };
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
      targetCollection = parsed.collection;
      rkey = parsed.rkey;
    }

    const res = await this.http.requestJson(
      `${identity.pdsEndpoint}/xrpc/com.atproto.repo.deleteRecord`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          repo: identity.did,
          collection: targetCollection,
          rkey,
        }),
        signal,
      },
    );
    if (res.status < 200 || res.status >= 300) {
      throw classifyBskyError(res.status, res.data, res.rateLimit);
    }
    this.logger?.info("bluesky.record.deleted", "Deleted Bluesky record", { collection: targetCollection, rkey });
    return { rkey, collection: targetCollection, deleted: true };
  }

  /**
   * Batch-fetches hydrated post views and engagement metrics in chunks of 25 AT-URIs.
   */
  async getPosts(uris: readonly string[], signal?: AbortSignal): Promise<BlueskyPostRecord[]> {
    const clean = [...new Set(uris.map((u) => u.trim()).filter((u) => u.length > 0))];
    if (clean.length === 0) {
      throw new PubKitError("args.invalid", "At least one AT-URI is required.");
    }

    const hasPassword = Boolean(this.credentials.auth?.appPassword);
    const headers: Record<string, string> = {};
    let host = this.publicApiUrl;
    if (hasPassword) {
      const identity = await this.resolveIdentity(signal);
      const session = await this.ensureSession(signal);
      host = identity.pdsEndpoint;
      headers["Authorization"] = `Bearer ${session.accessToken}`;
    }

    const out: BlueskyPostRecord[] = [];
    for (let i = 0; i < clean.length; i += 25) {
      const chunk = clean.slice(i, i + 25);
      const qs = chunk.map((u) => `uris=${encodeURIComponent(u)}`).join("&");
      const res = await this.http.requestJson<{ posts?: Array<Record<string, unknown>> }>(
        `${host}/xrpc/app.bsky.feed.getPosts?${qs}`,
        { method: "GET", headers, signal },
      );
      if (res.status < 200 || res.status >= 300) {
        throw classifyBskyError(res.status, res.data, res.rateLimit);
      }
      if (Array.isArray(res.data?.posts)) {
        for (const view of res.data.posts) out.push(normalizePostView(view));
      }
    }
    return out;
  }

  /**
   * Authoritative repo listing via `com.atproto.repo.listRecords` on the user's PDS
   * (zero 3,200 cap, zero AppView filtering).
   */
  async listRepoRecords(
    collection = "app.bsky.feed.post",
    options: { maxPages?: number; maxItems?: number; cursor?: string; reverse?: boolean; signal?: AbortSignal } = {},
  ): Promise<BlueskyFeedResult> {
    const identity = await this.resolveIdentity(options.signal);
    const maxPages = options.maxPages ?? 10;
    const maxItems = options.maxItems ?? 500;
    const headers: Record<string, string> = {};
    if (this.credentials.auth?.appPassword) {
      const session = await this.ensureSession(options.signal);
      headers["Authorization"] = `Bearer ${session.accessToken}`;
    }

    const items: BlueskyPostRecord[] = [];
    const seen = new Set<string>();
    let cursor = options.cursor;
    let pagesFetched = 0;
    let hasMore = false;
    let lastRateLimit: BlueskyFeedResult["rateLimit"];

    while (pagesFetched < maxPages && items.length < maxItems) {
      const limit = Math.min(100, maxItems - items.length);
      const params = new URLSearchParams({
        repo: identity.did,
        collection,
        limit: String(limit),
      });
      if (cursor) params.set("cursor", cursor);
      if (options.reverse) params.set("reverse", "true");

      const res = await this.http.requestJson<{
        records?: Array<{ uri: string; cid: string; value: Record<string, unknown> }>;
        cursor?: string;
      }>(`${identity.pdsEndpoint}/xrpc/com.atproto.repo.listRecords?${params.toString()}`, {
        method: "GET",
        headers,
        signal: options.signal,
      });
      if (res.status < 200 || res.status >= 300) {
        throw classifyBskyError(res.status, res.data, res.rateLimit);
      }
      pagesFetched += 1;
      lastRateLimit = res.rateLimit;

      const recs = res.data?.records ?? [];
      for (const r of recs) {
        if (seen.has(r.uri)) continue;
        seen.add(r.uri);
        items.push(normalizeRawRepoPost(r.uri, r.cid, r.value, identity.handle));
        if (items.length >= maxItems) break;
      }

      if (!res.data?.cursor || recs.length === 0) {
        cursor = undefined;
        hasMore = false;
        break;
      }
      cursor = res.data.cursor;
      hasMore = true;
    }

    return { items, nextCursor: cursor ?? null, hasMore, pagesFetched, rateLimit: lastRateLimit };
  }

  async search(query: string, options: BlueskySearchOptions = {}): Promise<BlueskyFeedResult> {
    const clean = query.trim();
    if (!clean) throw new PubKitError("args.invalid", "Bluesky search query cannot be empty.");

    // Route search through authenticated session when available because public.api.bsky.app often returns 403.
    const headers: Record<string, string> = {};
    let host = this.publicApiUrl;
    if (this.credentials.auth?.appPassword) {
      const identity = await this.resolveIdentity(options.signal);
      const session = await this.ensureSession(options.signal);
      host = identity.pdsEndpoint;
      headers["Authorization"] = `Bearer ${session.accessToken}`;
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
      const params = new URLSearchParams({ q: clean, limit: String(limit) });
      if (options.sort) params.set("sort", options.sort);
      if (options.since) params.set("since", options.since);
      if (options.until) params.set("until", options.until);
      if (options.author) params.set("author", options.author);
      if (options.lang) params.set("lang", options.lang);
      if (options.domain) params.set("domain", options.domain);
      if (options.tags) {
        for (const t of options.tags) params.append("tag", t.replace(/^#/, ""));
      }
      if (cursor) params.set("cursor", cursor);

      const res = await this.http.requestJson<{ posts?: Array<Record<string, unknown>>; cursor?: string }>(
        `${host}/xrpc/app.bsky.feed.searchPosts?${params.toString()}`,
        { method: "GET", headers, signal: options.signal },
      );
      if (res.status < 200 || res.status >= 300) {
        throw classifyBskyError(res.status, res.data, res.rateLimit);
      }
      pagesFetched += 1;
      lastRateLimit = res.rateLimit;
      const posts = res.data?.posts ?? [];
      for (const p of posts) {
        const rec = normalizePostView(p);
        if (seen.has(rec.uri)) continue;
        seen.add(rec.uri);
        items.push(rec);
        if (items.length >= maxItems) break;
      }
      if (!res.data?.cursor || posts.length === 0) {
        cursor = undefined;
        hasMore = false;
        break;
      }
      cursor = res.data.cursor;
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
      const actor = webMatch[1]!;
      const rkey = webMatch[2]!;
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
      const params = new URLSearchParams({ [paramName]: paramValue, limit: String(limit) });
      if (cursor) params.set("cursor", cursor);
      const res = await this.http.requestJson<{
        feed?: Array<{ post: Record<string, unknown> }>;
        cursor?: string;
      }>(`${this.publicApiUrl}/xrpc/${nsid}?${params.toString()}`, {
        method: "GET",
        signal: options.signal,
      });
      if (res.status < 200 || res.status >= 300) {
        throw classifyBskyError(res.status, res.data, res.rateLimit);
      }
      pagesFetched += 1;
      lastRateLimit = res.rateLimit;
      const feed = res.data?.feed ?? [];
      for (const entry of feed) {
        if (!entry.post) continue;
        const rec = normalizePostView(entry.post);
        if (seen.has(rec.uri)) continue;
        seen.add(rec.uri);
        items.push(rec);
        if (items.length >= maxItems) break;
      }
      if (!res.data?.cursor || feed.length === 0) {
        cursor = undefined;
        hasMore = false;
        break;
      }
      cursor = res.data.cursor;
      hasMore = true;
    }

    return { items, nextCursor: cursor ?? null, hasMore, pagesFetched, rateLimit: lastRateLimit };
  }

  /**
   * Authoritative PDS sync using `listRecords`, oldest-to-newest gap-free hydration,
   * configurable StorageLayout, and zero-HTTP-request content-addressed `cid` media dedup
   * via `com.atproto.sync.getBlob`.
   */
  async sync(storageInput: StorageLayout, options: BlueskySyncOptions = {}): Promise<BlueskySyncResult> {
    const layout = resolveStorageLayout(storageInput);
    const identity = await this.resolveIdentity(options.signal);
    const existingState = await readSyncState(layout.stateFile, "bluesky");
    const knownIds = new Set<string>(existingState?.knownIds ?? []);
    let watermark = {
      newestId: existingState?.newestId ?? null,
      newestCreatedAt: existingState?.newestCreatedAt ?? null,
    };

    const fullSync = options.fullSync ?? false;
    const refreshExisting = options.refreshExisting ?? false;

    const listed = await this.listRepoRecords(options.collection ?? "app.bsky.feed.post", {
      maxPages: options.maxPages ?? 10,
      maxItems: options.maxItems ?? 500,
      signal: options.signal,
    });

    const targets: BlueskyPostRecord[] = [];
    let skippedKnown = 0;
    for (const item of listed.items) {
      if (!fullSync && !refreshExisting && knownIds.has(item.rkey)) {
        skippedKnown += 1;
        continue;
      }
      targets.push(item);
    }

    // Optional batch metrics hydration (25 URIs per call)
    const metricsByUri = new Map<string, BlueskyMetrics>();
    if ((options.hydrateMetrics ?? false) && targets.length > 0) {
      const views = await this.getPosts(
        targets.map((t) => t.uri),
        options.signal,
      );
      for (const v of views) {
        if (v.metrics) metricsByUri.set(v.uri, v.metrics);
      }
    }

    const ordered = orderOldestFirst(targets);
    let written = 0;
    let unchanged = 0;
    let mediaDownloaded = 0;
    let mediaSkipped = 0;

    const persistState = async (updateSyncAt: boolean): Promise<SyncState> => {
      const next: SyncState = {
        format: SYNC_STATE_FORMAT,
        platform: "bluesky",
        accountId: identity.did,
        newestId: watermark.newestId,
        newestCreatedAt: watermark.newestCreatedAt,
        lastSyncAt: updateSyncAt ? new Date(this.now()).toISOString() : (existingState?.lastSyncAt ?? null),
        knownIds: [...knownIds],
      };
      await writeSyncState(layout.stateFile, next);
      return next;
    };

    try {
      for (const item of ordered) {
        throwIfAborted(options.signal);
        const metrics = metricsByUri.get(item.uri) ?? item.metrics;
        const postToSave: BlueskyPostRecord = metrics ? { ...item, metrics } : { ...item };

        if (
          postToSave.media &&
          postToSave.media.length > 0 &&
          (options.downloadMedia ?? Boolean(layout.mediaDir || layout.imagesDir || layout.videosDir))
        ) {
          const updatedMedia: BlueskyMediaRecord[] = [];
          for (const m of postToSave.media) {
            const destPath = resolveMediaFilePath(layout, {
              postId: postToSave.rkey,
              mediaId: m.cid,
              kind: m.kind,
              ext: extForMime(m.mimeType),
              createdAt: postToSave.createdAt,
            });
            if (!destPath) {
              updatedMedia.push(m);
              continue;
            }
            // Content-addressed CID: if file exists locally, skip with zero HTTP requests!
            let exists = false;
            try {
              await access(destPath);
              exists = true;
            } catch {
              exists = false;
            }
            if (exists) {
              mediaSkipped += 1;
              updatedMedia.push({ ...m, localPath: path.relative(layout.postsDir, destPath) });
            } else {
              const blobUrl = `${identity.pdsEndpoint}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(identity.did)}&cid=${encodeURIComponent(m.cid)}`;
              const dl = await this.http.downloadBinaryAtomic(blobUrl, destPath, { signal: options.signal });
              mediaDownloaded += 1;
              updatedMedia.push({
                ...m,
                localPath: path.relative(layout.postsDir, destPath),
                sha256: dl.sha256,
                bytes: dl.bytes,
              });
            }
          }
          postToSave.media = updatedMedia;
        }

        const postPath = resolvePostFilePath(layout, { id: postToSave.rkey, createdAt: postToSave.createdAt });
        const metaPath = resolveMetadataFilePath(layout, { id: postToSave.rkey, createdAt: postToSave.createdAt });

        if (metaPath) {
          const { metrics: mStats, media, ...corePost } = postToSave;
          const pRes = await writeCanonicalJsonIfChanged(postPath, corePost);
          const mRes = await writeCanonicalJsonIfChanged(metaPath, {
            rkey: postToSave.rkey,
            uri: postToSave.uri,
            cid: postToSave.cid,
            ...(mStats ? { metrics: mStats } : {}),
            ...(media ? { media } : {}),
          });
          if (pRes.written || mRes.written) written += 1;
          else unchanged += 1;
        } else {
          const res = await writeCanonicalJsonIfChanged(postPath, postToSave);
          if (res.written) written += 1;
          else unchanged += 1;
        }

        knownIds.add(postToSave.rkey);
        watermark = updateUtcWatermark(watermark, { id: postToSave.rkey, createdAt: postToSave.createdAt });
      }

      const finalState = await persistState(true);
      return {
        postsDir: layout.postsDir,
        stateFile: layout.stateFile,
        pagesFetched: listed.pagesFetched,
        discovered: listed.items.length,
        written,
        unchanged,
        skippedKnown,
        mediaDownloaded,
        mediaSkipped,
        state: finalState,
      };
    } catch (err) {
      if (written > 0 || unchanged > 0) {
        await persistState(false).catch(() => {});
      }
      throw err;
    }
  }

  async refreshMetrics(
    storageInput: StorageLayout,
    options: BlueskyRefreshMetricsOptions = {},
  ): Promise<BlueskyRefreshMetricsResult> {
    const layout = resolveStorageLayout(storageInput);
    const identity = await this.resolveIdentity(options.signal);
    const existingState = await readSyncState(layout.stateFile, "bluesky");
    const targetUris =
      options.uris && options.uris.length > 0
        ? options.uris
        : (existingState?.knownIds ?? []).map((rkey) => `at://${identity.did}/app.bsky.feed.post/${rkey}`);

    if (targetUris.length === 0) {
      return { checked: 0, updated: 0, unchanged: 0, notFoundUris: [] };
    }

    const views = await this.getPosts(targetUris, options.signal);
    const byUri = new Map(views.map((v) => [v.uri, v]));
    const notFoundUris = targetUris.filter((u) => !byUri.has(u));
    const cutoffMs = options.recentDays !== undefined ? this.now() - options.recentDays * 24 * 60 * 60 * 1000 : null;

    let updated = 0;
    let unchanged = 0;

    for (const fresh of views) {
      if (cutoffMs !== null && fresh.createdAt) {
        const ms = Date.parse(fresh.createdAt);
        if (Number.isFinite(ms) && ms < cutoffMs) continue;
      }
      const postPath = resolvePostFilePath(layout, { id: fresh.rkey, createdAt: fresh.createdAt });
      const metaPath = resolveMetadataFilePath(layout, { id: fresh.rkey, createdAt: fresh.createdAt });

      if (metaPath) {
        let prevMeta: Record<string, unknown> = {};
        try {
          prevMeta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
        } catch {
          // New meta file
        }
        const nextMeta = {
          ...prevMeta,
          rkey: fresh.rkey,
          uri: fresh.uri,
          cid: fresh.cid,
          ...(fresh.metrics ? { metrics: fresh.metrics } : {}),
        };
        const res = await writeCanonicalJsonIfChanged(metaPath, nextMeta);
        if (res.written) updated += 1;
        else unchanged += 1;
      } else {
        let prevPost: Record<string, unknown> = {};
        try {
          prevPost = JSON.parse(await readFile(postPath, "utf8")) as Record<string, unknown>;
        } catch {
          // Fallback to fresh
        }
        const merged = {
          ...fresh,
          ...prevPost,
          ...(fresh.metrics ? { metrics: fresh.metrics } : {}),
        };
        const res = await writeCanonicalJsonIfChanged(postPath, merged);
        if (res.written) updated += 1;
        else unchanged += 1;
      }
    }

    return { checked: views.length, updated, unchanged, notFoundUris };
  }
}

export function createBlueskyClient(options: BlueskyClientOptions): BlueskyClient {
  return new BlueskyClient(options);
}
