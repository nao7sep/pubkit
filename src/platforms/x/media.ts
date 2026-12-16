/**
 * X API v2 media upload (simple + chunked + STATUS polling + /2/media/metadata alt text)
 * and media normalization/download URL helpers (requesting `name=orig` for photos).
 */

import { open, stat } from "node:fs/promises";
import path from "node:path";
import { PubKitError, fsError, throwIfAborted } from "../../core/errors.ts";
import type { HttpTransport } from "../../core/http.ts";
import { pollUntilDone } from "../../core/loops.ts";
import { prepareOutboundImage, prepareOutboundVideo } from "../../core/media-prep.ts";
import type { RateLimitInfo } from "../../core/types.ts";
import type { XAuthProvider } from "./auth.ts";
import type { XMediaCategory, XMediaInput, XMediaRecord } from "./types.ts";
import { X_MAX_IMAGE_BYTES, X_MAX_VIDEO_BYTES, inferXMediaCategory } from "./validate.ts";

const CHUNK_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB (< 5 MB recommended chunk ceiling)

function mimeForFile(filePath: string, category: XMediaCategory): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  if (ext === ".mov") return "video/quicktime";
  if (ext === ".mp4") return "video/mp4";
  if (category === "tweet_gif") return "image/gif";
  if (category === "tweet_video") return "video/mp4";
  return "image/jpeg";
}

export interface UploadedXMedia {
  mediaId: string;
}

export interface XMediaUploadDeps {
  baseUrl: string;
  http: HttpTransport;
  auth: XAuthProvider;
  classifyError: (status: number, data: unknown, rateLimit?: RateLimitInfo) => PubKitError;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  uploadTimeoutMs?: number;
  rawMedia?: boolean;
  signal?: AbortSignal;
}

async function xMediaRequest(
  method: "GET" | "POST",
  url: string,
  deps: XMediaUploadDeps,
  options: { contentType?: string; body?: RequestInit["body"]; timeoutMs?: number } = {},
): Promise<Record<string, unknown>> {
  const authHeader = await deps.auth.resolveAuthHeader(method, url, "user-any");
  const headers: Record<string, string> = { Authorization: authHeader };
  if (options.contentType) headers["Content-Type"] = options.contentType;
  const res = await deps.http.requestJson<Record<string, unknown>>(url, {
    method,
    headers,
    body: options.body,
    timeoutMs: options.timeoutMs,
    signal: deps.signal,
  });
  if (res.status < 200 || res.status >= 300) {
    throw deps.classifyError(res.status, res.data, res.rateLimit);
  }
  return res.data ?? {};
}

export async function uploadXMedia(item: XMediaInput, deps: XMediaUploadDeps): Promise<UploadedXMedia> {
  const category = inferXMediaCategory(item.path, item.mediaCategory);
  if (!category) {
    throw new PubKitError("validation.failed", `Unsupported X media file: ${item.path}`);
  }

  let uploaded: UploadedXMedia;
  if (category === "tweet_image") {
    const prepared = await prepareOutboundImage(item.path, {
      maxBytes: X_MAX_IMAGE_BYTES,
      rawMedia: deps.rawMedia,
    });
    uploaded = await uploadSimpleImageBytes(prepared.bytes, prepared.mimeType, prepared.filename, category, deps);
  } else if (category === "tweet_video") {
    const prepared = await prepareOutboundVideo(item.path, {
      maxBytes: X_MAX_VIDEO_BYTES,
      rawMedia: deps.rawMedia,
      allowMovFallback: true,
      signal: deps.signal,
    });
    try {
      uploaded = await uploadChunkedMedia(prepared.path, prepared.bytes, prepared.mimeType, category, deps);
    } finally {
      await prepared.cleanup();
    }
  } else {
    const mime = mimeForFile(item.path, category);
    const info = await stat(item.path);
    uploaded = await uploadChunkedMedia(item.path, info.size, mime, category, deps);
  }

  if (item.altText && item.altText.trim().length > 0) {
    await xMediaRequest("POST", `${deps.baseUrl}/2/media/metadata`, deps, {
      contentType: "application/json",
      body: JSON.stringify({
        id: uploaded.mediaId,
        metadata: { alt_text: { text: item.altText.trim() } },
      }),
    });
  }

  return uploaded;
}

async function uploadSimpleImageBytes(
  bytes: Buffer,
  mime: string,
  filename: string,
  category: XMediaCategory,
  deps: XMediaUploadDeps,
): Promise<UploadedXMedia> {
  const form = new FormData();
  form.append("media", new Blob([new Uint8Array(bytes)], { type: mime }), filename);
  form.append("media_category", category);

  const res = await xMediaRequest("POST", `${deps.baseUrl}/2/media/upload`, deps, { body: form });
  const data = (res["data"] as Record<string, unknown> | undefined) ?? res;
  const mediaId = String(data?.["id"] ?? data?.["media_id_string"] ?? "");
  if (!mediaId) {
    throw new PubKitError("api.http", "X v2 media upload response missing media id.");
  }
  return { mediaId };
}

async function uploadChunkedMedia(
  filePath: string,
  totalBytes: number,
  mime: string,
  category: XMediaCategory,
  deps: XMediaUploadDeps,
): Promise<UploadedXMedia> {
  // 1. Initialize
  const initRes = await xMediaRequest("POST", `${deps.baseUrl}/2/media/upload/initialize`, deps, {
    contentType: "application/json",
    body: JSON.stringify({
      total_bytes: totalBytes,
      media_type: mime,
      media_category: category,
    }),
  });
  const initData = (initRes["data"] as Record<string, unknown> | undefined) ?? initRes;
  const mediaId = String(initData?.["id"] ?? "");
  if (!mediaId) {
    throw new PubKitError("api.http", "X chunked media initialize response missing id.");
  }

  // 2. Append chunks streamed from disk
  const fh = await open(filePath, "r");
  try {
    let offset = 0;
    let segmentIndex = 0;
    while (offset < totalBytes) {
      throwIfAborted(deps.signal);
      const len = Math.min(CHUNK_SIZE_BYTES, totalBytes - offset);
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await fh.read(buf, 0, len, offset);
      if (bytesRead === 0) {
        throw fsError(filePath, "reading chunked media (file truncated during upload)", new Error("Unexpected EOF"));
      }
      const slice = bytesRead === len ? buf : buf.subarray(0, bytesRead);

      const form = new FormData();
      form.append("segment_index", String(segmentIndex));
      form.append("media", new Blob([slice], { type: "application/octet-stream" }), `chunk-${segmentIndex}`);

      await xMediaRequest("POST", `${deps.baseUrl}/2/media/upload/${encodeURIComponent(mediaId)}/append`, deps, {
        body: form,
        timeoutMs: deps.uploadTimeoutMs ?? 120_000,
      });

      offset += bytesRead;
      segmentIndex += 1;
    }
  } finally {
    await fh.close();
  }

  // 3. Finalize
  const finRes = await xMediaRequest(
    "POST",
    `${deps.baseUrl}/2/media/upload/${encodeURIComponent(mediaId)}/finalize`,
    deps,
  );
  const finData = (finRes["data"] as Record<string, unknown> | undefined) ?? finRes;
  let proc = finData?.["processing_info"] as Record<string, unknown> | undefined;

  // 4. STATUS polling if server returns processing_info
  if (proc && (proc["state"] === "pending" || proc["state"] === "in_progress")) {
    const firstWaitSec = typeof proc["check_after_secs"] === "number" ? proc["check_after_secs"] : 3;
    proc = await pollUntilDone({
      maxAttempts: 90,
      initialDelayMs: Math.max(1, firstWaitSec) * 1000,
      defaultDelayMs: 3_000,
      timeoutMessage: `X media processing timed out for media ${mediaId}.`,
      sleep: deps.sleep,
      signal: deps.signal,
      check: async () => {
        const statusRes = await xMediaRequest(
          "GET",
          `${deps.baseUrl}/2/media/upload?command=STATUS&media_id=${encodeURIComponent(mediaId)}`,
          deps,
        );
        const stData = (statusRes["data"] as Record<string, unknown> | undefined) ?? statusRes;
        const nextProc = stData?.["processing_info"] as Record<string, unknown> | undefined;
        if (!nextProc || (nextProc["state"] !== "pending" && nextProc["state"] !== "in_progress")) {
          return { done: true, value: nextProc };
        }
        const waitSec = typeof nextProc["check_after_secs"] === "number" ? nextProc["check_after_secs"] : 3;
        return { done: false, delayMs: Math.max(1, waitSec) * 1000 };
      },
    });
  }

  if (proc && proc["state"] === "failed") {
    const errObj = proc["error"] as Record<string, unknown> | undefined;
    throw new PubKitError(
      "media.processingFailed",
      `X media processing failed for ${mediaId}: ${String(errObj?.["message"] ?? "unknown error")}`,
      { details: { mediaId, error: errObj } },
    );
  }

  return { mediaId };
}

export function normalizeXMediaObject(raw: Record<string, unknown>): XMediaRecord {
  const mediaKey = String(raw["media_key"] ?? "");
  const type = String(raw["type"] ?? "photo");
  let bestVideoUrl: string | undefined;

  if (Array.isArray(raw["variants"])) {
    let bestBitrate = -1;
    for (const v of raw["variants"] as Array<Record<string, unknown>>) {
      if (v["content_type"] === "video/mp4" && typeof v["url"] === "string") {
        const br = typeof v["bit_rate"] === "number" ? v["bit_rate"] : 0;
        if (br > bestBitrate) {
          bestBitrate = br;
          bestVideoUrl = v["url"];
        }
      }
    }
  }

  return {
    mediaKey,
    type,
    ...(typeof raw["url"] === "string" ? { url: raw["url"] } : {}),
    ...(typeof raw["preview_image_url"] === "string" ? { previewImageUrl: raw["preview_image_url"] } : {}),
    ...(typeof raw["alt_text"] === "string" ? { altText: raw["alt_text"] } : {}),
    ...(typeof raw["width"] === "number" ? { width: raw["width"] } : {}),
    ...(typeof raw["height"] === "number" ? { height: raw["height"] } : {}),
    ...(typeof raw["duration_ms"] === "number" ? { durationMs: raw["duration_ms"] } : {}),
    ...(bestVideoUrl ? { bestVideoUrl } : {}),
  };
}

function upgradePbsPhotoToOrig(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname.toLowerCase() === "pbs.twimg.com" && !parsed.searchParams.has("name")) {
      parsed.searchParams.set("name", "orig");
      return parsed.toString();
    }
  } catch {
    // keep rawUrl
  }
  return rawUrl;
}

export function pickDownloadUrlAndExt(media: XMediaRecord): { url: string; kind: "image" | "video"; ext: string } | null {
  if (media.type === "video" || media.type === "animated_gif") {
    // Never silently substitute a JPEG previewImageUrl when an MP4 variant is missing.
    if (!media.bestVideoUrl) return null;
    return { url: media.bestVideoUrl, kind: "video", ext: "mp4" };
  }
  if (!media.url) return null;
  let ext = "jpg";
  try {
    const pathname = new URL(media.url).pathname;
    const rawExt = path.extname(pathname).replace(/^\./, "").toLowerCase();
    if (rawExt && /^[a-z0-9]{2,5}$/.test(rawExt)) ext = rawExt;
  } catch {
    // fallback jpg
  }
  return { url: upgradePbsPhotoToOrig(media.url), kind: "image", ext };
}
