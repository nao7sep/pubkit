/**
 * X API v2 media upload (simple + chunked + STATUS polling + /2/media/metadata alt text)
 * and media download helpers with immutable `media_key` deduplication.
 */

import { open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { PubKitError, throwIfAborted, type HttpTransport } from "../../core/index.ts";
import type { XAuthProvider } from "./auth.ts";
import type { XMediaCategory, XMediaInput, XMediaRecord } from "./types.ts";
import { inferXMediaCategory } from "./validate.ts";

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
  mediaKey?: string;
  expiresAfterSecs?: number;
}

export async function uploadXMedia(
  item: XMediaInput,
  deps: {
    baseUrl: string;
    http: HttpTransport;
    auth: XAuthProvider;
    sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
    signal?: AbortSignal;
  },
): Promise<UploadedXMedia> {
  const category = inferXMediaCategory(item.path, item.mediaCategory);
  if (!category) {
    throw new PubKitError("validation.failed", `Unsupported X media file: ${item.path}`);
  }
  const mime = mimeForFile(item.path, category);
  const info = await stat(item.path);

  let uploaded: UploadedXMedia;
  if (category === "tweet_image" && info.size <= 5 * 1024 * 1024) {
    uploaded = await uploadSimpleImage(item.path, mime, category, deps);
  } else {
    uploaded = await uploadChunkedMedia(item.path, info.size, mime, category, deps);
  }

  if (item.altText && item.altText.trim().length > 0) {
    const metaUrl = `${deps.baseUrl}/2/media/metadata`;
    const authHeader = await deps.auth.resolveAuthHeader("POST", metaUrl, "user-any", deps.signal);
    const metaRes = await deps.http.requestJson<Record<string, unknown>>(metaUrl, {
      method: "POST",
      headers: {
        Authorization: authHeader,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        id: uploaded.mediaId,
        metadata: { alt_text: { text: item.altText.trim() } },
      }),
      signal: deps.signal,
    });
    if (metaRes.status < 200 || metaRes.status >= 300) {
      throw new PubKitError(
        metaRes.status === 403 ? "auth.scopeMissing" : "api.http",
        `X /2/media/metadata alt_text failed (HTTP ${metaRes.status}).`,
        { httpStatus: metaRes.status, rateLimit: metaRes.rateLimit },
      );
    }
  }

  return uploaded;
}

async function uploadSimpleImage(
  filePath: string,
  mime: string,
  category: XMediaCategory,
  deps: { baseUrl: string; http: HttpTransport; auth: XAuthProvider; signal?: AbortSignal },
): Promise<UploadedXMedia> {
  const url = `${deps.baseUrl}/2/media/upload`;
  const bytes = await readFile(filePath);
  const form = new FormData();
  form.append("media", new Blob([bytes], { type: mime }), path.basename(filePath));
  form.append("media_category", category);

  const authHeader = await deps.auth.resolveAuthHeader("POST", url, "user-any", deps.signal);
  const res = await deps.http.requestJson<Record<string, unknown>>(url, {
    method: "POST",
    headers: { Authorization: authHeader },
    body: form,
    signal: deps.signal,
  });

  if (res.status < 200 || res.status >= 300) {
    throw new PubKitError(
      res.status === 429 ? "api.rateLimited" : "api.http",
      `X v2 media upload failed (HTTP ${res.status}).`,
      { httpStatus: res.status, rateLimit: res.rateLimit },
    );
  }

  const data = (res.data?.["data"] as Record<string, unknown> | undefined) ?? res.data;
  const mediaId = String(data?.["id"] ?? data?.["media_id_string"] ?? "");
  if (!mediaId) {
    throw new PubKitError("api.http", "X v2 media upload response missing media id.");
  }
  return {
    mediaId,
    mediaKey: typeof data?.["media_key"] === "string" ? data["media_key"] : undefined,
    expiresAfterSecs: typeof data?.["expires_after_secs"] === "number" ? data["expires_after_secs"] : undefined,
  };
}

async function uploadChunkedMedia(
  filePath: string,
  totalBytes: number,
  mime: string,
  category: XMediaCategory,
  deps: {
    baseUrl: string;
    http: HttpTransport;
    auth: XAuthProvider;
    sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
    signal?: AbortSignal;
  },
): Promise<UploadedXMedia> {
  // 1. Initialize
  const initUrl = `${deps.baseUrl}/2/media/upload/initialize`;
  const initAuth = await deps.auth.resolveAuthHeader("POST", initUrl, "user-any", deps.signal);
  const initRes = await deps.http.requestJson<Record<string, unknown>>(initUrl, {
    method: "POST",
    headers: { Authorization: initAuth, "Content-Type": "application/json" },
    body: JSON.stringify({
      total_bytes: totalBytes,
      media_type: mime,
      media_category: category,
    }),
    signal: deps.signal,
  });
  if (initRes.status < 200 || initRes.status >= 300) {
    throw new PubKitError("api.http", `X chunked media initialize failed (HTTP ${initRes.status}).`, {
      httpStatus: initRes.status,
      rateLimit: initRes.rateLimit,
    });
  }
  const initData = (initRes.data?.["data"] as Record<string, unknown> | undefined) ?? initRes.data;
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
      const slice = bytesRead === len ? buf : buf.subarray(0, bytesRead);

      const appendUrl = `${deps.baseUrl}/2/media/upload/${encodeURIComponent(mediaId)}/append`;
      const appendAuth = await deps.auth.resolveAuthHeader("POST", appendUrl, "user-any", deps.signal);
      const form = new FormData();
      form.append("segment_index", String(segmentIndex));
      form.append("media", new Blob([slice], { type: "application/octet-stream" }), `chunk-${segmentIndex}`);

      const appendRes = await deps.http.requestJson(appendUrl, {
        method: "POST",
        headers: { Authorization: appendAuth },
        body: form,
        signal: deps.signal,
      });
      if (appendRes.status < 200 || appendRes.status >= 300) {
        throw new PubKitError(
          "api.http",
          `X chunked media append failed at segment ${segmentIndex} (HTTP ${appendRes.status}).`,
          { httpStatus: appendRes.status, rateLimit: appendRes.rateLimit },
        );
      }

      offset += bytesRead;
      segmentIndex += 1;
    }
  } finally {
    await fh.close();
  }

  // 3. Finalize
  const finUrl = `${deps.baseUrl}/2/media/upload/${encodeURIComponent(mediaId)}/finalize`;
  const finAuth = await deps.auth.resolveAuthHeader("POST", finUrl, "user-any", deps.signal);
  const finRes = await deps.http.requestJson<Record<string, unknown>>(finUrl, {
    method: "POST",
    headers: { Authorization: finAuth },
    signal: deps.signal,
  });
  if (finRes.status < 200 || finRes.status >= 300) {
    throw new PubKitError("api.http", `X chunked media finalize failed (HTTP ${finRes.status}).`, {
      httpStatus: finRes.status,
      rateLimit: finRes.rateLimit,
    });
  }

  const finData = (finRes.data?.["data"] as Record<string, unknown> | undefined) ?? finRes.data;
  let proc = finData?.["processing_info"] as Record<string, unknown> | undefined;

  // 4. STATUS polling if server returns processing_info
  let polls = 0;
  while (proc && (proc["state"] === "pending" || proc["state"] === "in_progress")) {
    polls += 1;
    if (polls > 60) {
      throw new PubKitError("api.timeout", `X media processing timed out for media ${mediaId}.`);
    }
    const waitSec = typeof proc["check_after_secs"] === "number" ? proc["check_after_secs"] : 3;
    await deps.sleep(Math.max(1, waitSec) * 1000, deps.signal);

    const statusUrl = `${deps.baseUrl}/2/media/upload?command=STATUS&media_id=${encodeURIComponent(mediaId)}`;
    const statusAuth = await deps.auth.resolveAuthHeader("GET", statusUrl, "user-any", deps.signal);
    const statusRes = await deps.http.requestJson<Record<string, unknown>>(statusUrl, {
      method: "GET",
      headers: { Authorization: statusAuth },
      signal: deps.signal,
    });
    if (statusRes.status < 200 || statusRes.status >= 300) {
      throw new PubKitError("api.http", `X media STATUS poll failed (HTTP ${statusRes.status}).`, {
        httpStatus: statusRes.status,
        rateLimit: statusRes.rateLimit,
      });
    }
    const stData = (statusRes.data?.["data"] as Record<string, unknown> | undefined) ?? statusRes.data;
    proc = stData?.["processing_info"] as Record<string, unknown> | undefined;
  }

  if (proc && proc["state"] === "failed") {
    const errObj = proc["error"] as Record<string, unknown> | undefined;
    throw new PubKitError(
      "media.processingFailed",
      `X media processing failed for ${mediaId}: ${String(errObj?.["message"] ?? "unknown error")}`,
      { details: { mediaId, error: errObj } },
    );
  }

  return {
    mediaId,
    mediaKey: typeof initData?.["media_key"] === "string" ? initData["media_key"] : undefined,
    expiresAfterSecs:
      typeof initData?.["expires_after_secs"] === "number" ? initData["expires_after_secs"] : undefined,
  };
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

export function pickDownloadUrlAndExt(media: XMediaRecord): { url: string; kind: "image" | "video"; ext: string } | null {
  if (media.bestVideoUrl) {
    return { url: media.bestVideoUrl, kind: "video", ext: "mp4" };
  }
  const url = media.url ?? media.previewImageUrl;
  if (!url) return null;
  let ext = "jpg";
  try {
    const pathname = new URL(url).pathname;
    const rawExt = path.extname(pathname).replace(/^\./, "").toLowerCase();
    if (rawExt && /^[a-z0-9]{2,5}$/.test(rawExt)) ext = rawExt;
  } catch {
    // fallback jpg
  }
  return { url, kind: "image", ext };
}
