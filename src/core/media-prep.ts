/**
 * Batteries-included outbound social media preparation:
 *
 * - Images (in memory, source file untouched): bakes EXIF orientation, transforms any embedded
 *   ICC profile into independently valid sRGB, strips all EXIF/XMP/IPTC/ICC metadata, bounds
 *   inside 3840x3840 (`withoutEnlargement`), encodes as WebP (quality 82, effort 4,
 *   alphaQuality 100, smartSubsample), and if the encoded output exceeds the platform's hard byte
 *   cap, steps down the bounding box in 1/8 increments of 3840 (3360 -> 2880 -> 2400 -> 1920 ->
 *   1440 -> 960) while keeping WebP quality fixed at 82. Animated GIFs, animated WebP, and
 *   APNG pass through untouched.
 * - Videos (lossless stream copy via bundled pure-GPLv3 `ffmpeg`): inspects duration/dimensions and
 *   remuxes into a private (`0700`) temporary clean `faststart` MP4 (or MOV fallback when
 *   permitted) with `-map_metadata -1 -map_metadata:s:v -1 -map_metadata:s:a -1 -map_chapters -1
 *   -map 0:V -map 0:a? -c copy` to strip global and stream-level GPS, timestamps, and non-AV
 *   telemetry tracks without re-encoding.
 * - Single opt-out (`rawMedia: true`): sends untouched source bytes without resize, stripping, or
 *   invoking ffmpeg.
 */

import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import { resolveBundledFfmpegBinary, standardBundledFfmpegSearchDirs } from "appkit-ts/node";
import type sharpModule from "sharp";
import type { Metadata, OutputInfo } from "sharp";
import { PubKitError, fsError, throwIfAborted } from "./errors.ts";

let cachedSharp: typeof sharpModule | undefined;

async function getSharp(): Promise<typeof sharpModule> {
  if (cachedSharp) return cachedSharp;
  try {
    if (isSea()) {
      const requireFromExe = createRequire(process.execPath);
      const loaded = requireFromExe("sharp") as typeof sharpModule & {
        default?: typeof sharpModule;
      };
      cachedSharp = loaded.default ?? loaded;
      return cachedSharp;
    }
    const mod = await import("sharp");
    cachedSharp = (mod.default ?? mod) as typeof sharpModule;
    return cachedSharp;
  } catch (cause) {
    throw new PubKitError("media.processingFailed", "Failed to load sharp image processor.", {
      cause,
    });
  }
}

function resolveAppRoot(): string {
  if (isSea()) {
    return path.dirname(process.execPath);
  }
  const metaUrl = import.meta.url;
  if (typeof metaUrl === "string" && metaUrl.startsWith("file:")) {
    return path.resolve(path.dirname(fileURLToPath(metaUrl)), "..", "..");
  }
  return path.dirname(process.execPath);
}

export const OUTBOUND_IMAGE_MAX_EDGE = 3840;
export const OUTBOUND_IMAGE_STEP_NUMERATORS = [8, 7, 6, 5, 4, 3, 2] as const;
export const OUTBOUND_WEBP_STANDARD_OPTIONS = {
  quality: 82,
  effort: 4,
  alphaQuality: 100,
  smartSubsample: true,
} as const;

export interface PrepareOutboundImageOptions {
  /** Target platform's hard byte cap for the uploaded image. */
  maxBytes: number;
  /** Skip sanitization, color conversion, format conversion, and resizing; send untouched bytes. */
  rawMedia?: boolean;
  /** Override base bounding box long edge (defaults to 3840). */
  maxEdge?: number;
}

export interface PreparedOutboundImage {
  bytes: Buffer;
  mimeType: string;
  filename: string;
  width?: number;
  height?: number;
  sanitized: boolean;
  resized: boolean;
  originalBytes: number;
}

export interface VideoProbeInfo {
  durationSec?: number;
  width?: number;
  height?: number;
  hasAudio: boolean;
  hasPrivacyMetadata: boolean;
}

export interface PrepareOutboundVideoOptions {
  /** Target platform's hard byte cap for the uploaded video (optional). */
  maxBytes?: number;
  /** Skip metadata stripping remux and upload the original file path directly. */
  rawMedia?: boolean;
  /** Allow falling back to MOV container stream-copy if a `.mov` input cannot mux into MP4. */
  allowMovFallback?: boolean;
  /** Override path to the ffmpeg executable (defaults to bundled `ffmpeg`). */
  ffmpegPath?: string;
  signal?: AbortSignal;
}

export interface PreparedOutboundVideo {
  path: string;
  bytes: number;
  mimeType: string;
  filename: string;
  width?: number;
  height?: number;
  durationSec?: number;
  sanitized: boolean;
  /** Removes any temporary remuxed staging file; safe to call multiple times. */
  cleanup: () => Promise<void>;
}

function inferImageMime(filePath: string, detectedFormat?: string): string {
  const fmt = detectedFormat?.toLowerCase();
  if (fmt === "webp") return "image/webp";
  if (fmt === "png") return "image/png";
  if (fmt === "gif") return "image/gif";
  if (fmt === "jpeg" || fmt === "jpg") return "image/jpeg";

  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".webp") return "image/webp";
  if (ext === ".png") return "image/png";
  if (ext === ".gif") return "image/gif";
  return "image/jpeg";
}

function inferVideoMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".mov") return "video/quicktime";
  return "video/mp4";
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function isAnimatedPng(buf: Buffer): boolean {
  if (buf.byteLength < PNG_MAGIC.byteLength || !buf.subarray(0, 8).equals(PNG_MAGIC)) {
    return false;
  }
  let offset = 8;
  let seenSingleFrameAcTL = false;
  let seenIdat = false;
  while (offset + 12 <= buf.byteLength) {
    const chunkLen = buf.readUInt32BE(offset);
    const chunkType = buf.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const nextOffset = dataStart + chunkLen + 4;
    if (nextOffset > buf.byteLength || nextOffset <= offset) {
      return false;
    }
    if (chunkType === "acTL") {
      // Per APNG spec, acTL is 8 bytes (num_frames, num_plays) and must precede the first IDAT chunk.
      if (seenIdat || chunkLen !== 8) {
        return false;
      }
      const numFrames = buf.readUInt32BE(dataStart);
      if (numFrames > 1) {
        return true;
      }
      if (numFrames === 1) {
        seenSingleFrameAcTL = true;
      } else {
        return false;
      }
    } else if (chunkType === "fdAT") {
      // Single-frame APNG with an fdAT chunk has a distinct default IDAT fallback that must not overwrite the frame.
      if (seenSingleFrameAcTL) {
        return true;
      }
    } else if (chunkType === "IDAT") {
      seenIdat = true;
      if (!seenSingleFrameAcTL) {
        return false;
      }
    } else if (chunkType === "IEND") {
      return false;
    }
    offset = nextOffset;
  }
  return false;
}

function replaceFilenameExt(filename: string, nextExt: string): string {
  const ext = path.extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  return `${stem || "media"}${nextExt}`;
}

function uprightDimensions(
  width: number | undefined,
  height: number | undefined,
  orientation: number | undefined,
): { width?: number; height?: number } {
  if (!width || !height) return { width, height };
  // EXIF orientations 5..8 rotate by 90/270 degrees, swapping width and height.
  if (orientation !== undefined && orientation >= 5 && orientation <= 8) {
    return { width: height, height: width };
  }
  return { width, height };
}

/**
 * Computes candidate bounding-box edges for fixed-quality WebP step-down:
 * starts at `baseEdge` (8/8) and steps down by 1/8 increments (7/8..2/8), skipping any step
 * larger than the source's own longest edge after the initial pass.
 */
export function buildImageStepEdges(sourceLongEdge: number | undefined, baseEdge = OUTBOUND_IMAGE_MAX_EDGE): number[] {
  const effectiveInitial =
    sourceLongEdge !== undefined && sourceLongEdge > 0 ? Math.min(sourceLongEdge, baseEdge) : baseEdge;
  const edges: number[] = [baseEdge];
  for (const num of OUTBOUND_IMAGE_STEP_NUMERATORS.slice(1)) {
    const candidate = Math.round((baseEdge * num) / 8);
    if (candidate >= 1 && candidate < effectiveInitial) {
      edges.push(candidate);
    }
  }
  return edges;
}

export async function prepareOutboundImage(
  filePath: string,
  options: PrepareOutboundImageOptions,
): Promise<PreparedOutboundImage> {
  if (options.rawMedia !== undefined && typeof options.rawMedia !== "boolean") {
    throw new PubKitError("args.invalid", `rawMedia must be a boolean (got ${typeof options.rawMedia}).`);
  }
  const rawMode = options.rawMedia === true;

  let raw: Buffer;
  try {
    raw = await readFile(filePath);
  } catch (cause) {
    throw fsError(filePath, "reading image for upload", cause);
  }

  const sharp = await getSharp();
  const baseFilename = path.basename(filePath);
  let meta: Metadata | undefined;
  try {
    meta = await sharp(raw, { animated: true }).metadata();
  } catch (cause) {
    if (!rawMode) {
      throw new PubKitError("media.processingFailed", `Unable to decode image "${baseFilename}".`, {
        cause,
      });
    }
  }

  // With `animated: true`, sharp reports stacked frame height in `meta.height` and single-frame
  // height in `meta.pageHeight`; always use `pageHeight ?? height` for true display dimensions.
  const frameHeight = meta?.pageHeight ?? meta?.height;
  const upright = uprightDimensions(meta?.width, frameHeight, meta?.orientation);
  const isAnimated =
    (meta?.format === "gif" || meta?.format === "webp" || meta?.format === "png") &&
    ((meta?.pages ?? 1) > 1 || (meta?.format === "png" && isAnimatedPng(raw)));

  if (rawMode || isAnimated) {
    if (raw.byteLength > options.maxBytes) {
      throw new PubKitError(
        "validation.failed",
        `Image "${baseFilename}" (${raw.byteLength} bytes) exceeds platform limit (${options.maxBytes} bytes).`,
      );
    }
    return {
      bytes: raw,
      mimeType: inferImageMime(filePath, meta?.format),
      filename: baseFilename,
      width: upright.width,
      height: upright.height,
      sanitized: false,
      resized: false,
      originalBytes: raw.byteLength,
    };
  }

  const baseEdge = options.maxEdge ?? OUTBOUND_IMAGE_MAX_EDGE;

  // Encode directly on the first pass so libvips shrink-on-load operates at `baseEdge` without
  // materializing a full-resolution uncompressed pixel buffer in memory.
  let firstEncoded: { data: Buffer; info: OutputInfo };
  try {
    firstEncoded = await sharp(raw)
      .rotate()
      .resize({ width: baseEdge, height: baseEdge, fit: "inside", withoutEnlargement: true })
      .toColorspace("srgb")
      .webp(OUTBOUND_WEBP_STANDARD_OPTIONS)
      .toBuffer({ resolveWithObject: true });
  } catch (cause) {
    throw new PubKitError("media.processingFailed", `Failed to sanitize and encode image "${baseFilename}".`, {
      cause,
    });
  }

  const origWidth = upright.width ?? firstEncoded.info.width;
  const origHeight = upright.height ?? firstEncoded.info.height;
  let lastBytes = firstEncoded.data.byteLength;
  if (lastBytes <= options.maxBytes) {
    const resized = firstEncoded.info.width < origWidth || firstEncoded.info.height < origHeight;
    return {
      bytes: firstEncoded.data,
      mimeType: "image/webp",
      filename: replaceFilenameExt(baseFilename, ".webp"),
      width: firstEncoded.info.width,
      height: firstEncoded.info.height,
      sanitized: true,
      resized,
      originalBytes: raw.byteLength,
    };
  }

  const srcLongEdge = Math.max(origWidth, origHeight);
  const stepEdges = buildImageStepEdges(srcLongEdge, baseEdge);
  const retryEdges = stepEdges.slice(1);
  if (retryEdges.length > 0) {
    // Materialize a single `baseEdge`-capped raw pixel buffer for step-down retries, still
    // preserving shrink-on-load while avoiding repeated source decodes.
    let decoded: { data: Buffer; info: OutputInfo };
    try {
      decoded = await sharp(raw)
        .rotate()
        .resize({ width: baseEdge, height: baseEdge, fit: "inside", withoutEnlargement: true })
        .toColorspace("srgb")
        .raw()
        .toBuffer({ resolveWithObject: true });
    } catch (cause) {
      throw new PubKitError("media.processingFailed", `Failed to sanitize and encode image "${baseFilename}".`, {
        cause,
      });
    }

    const rawInput = {
      raw: {
        width: decoded.info.width,
        height: decoded.info.height,
        channels: decoded.info.channels,
      },
    };

    for (const edge of retryEdges) {
      let encoded: { data: Buffer; info: OutputInfo };
      try {
        encoded = await sharp(decoded.data, rawInput)
          .resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true })
          .webp(OUTBOUND_WEBP_STANDARD_OPTIONS)
          .toBuffer({ resolveWithObject: true });
      } catch (cause) {
        throw new PubKitError("media.processingFailed", `Failed to sanitize and encode image "${baseFilename}".`, {
          cause,
        });
      }

      lastBytes = encoded.data.byteLength;
      if (lastBytes <= options.maxBytes) {
        const resized = encoded.info.width < origWidth || encoded.info.height < origHeight;
        return {
          bytes: encoded.data,
          mimeType: "image/webp",
          filename: replaceFilenameExt(baseFilename, ".webp"),
          width: encoded.info.width,
          height: encoded.info.height,
          sanitized: true,
          resized,
          originalBytes: raw.byteLength,
        };
      }
    }
  }

  throw new PubKitError(
    "validation.failed",
    `Image "${baseFilename}" remained ${lastBytes} bytes after stepping down to ${stepEdges[stepEdges.length - 1]}px WebP (limit ${options.maxBytes} bytes).`,
  );
}

export function resolveFfmpegBinary(overridePath?: string): string {
  try {
    return resolveBundledFfmpegBinary("ffmpeg", {
      overridePath,
      searchDirs: standardBundledFfmpegSearchDirs({
        // In source/dev mode, `process.execPath` is the system Node binary (e.g. /opt/homebrew/bin/node),
        // so only search beside `execPath` when running inside the standalone SEA executable.
        execPath: isSea() ? process.execPath : undefined,
        appRoot: resolveAppRoot(),
      }),
    });
  } catch (cause) {
    throw new PubKitError(
      "media.processingFailed",
      cause instanceof Error ? cause.message : String(cause),
      { cause },
    );
  }
}

function runFfmpeg(
  ffmpegBin: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<{ code: number | null; stderr: string }> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegBin, [...args], {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });

    const headChunks: Buffer[] = [];
    let headBytes = 0;
    const tailChunks: Buffer[] = [];
    let tailBytes = 0;
    const MAX_HEAD_BYTES = 128 * 1024;
    const MAX_TAIL_BYTES = 128 * 1024;
    child.stderr?.on("data", (chunk: Buffer) => {
      if (headBytes < MAX_HEAD_BYTES) {
        const take = Math.min(chunk.byteLength, MAX_HEAD_BYTES - headBytes);
        headChunks.push(take === chunk.byteLength ? chunk : chunk.subarray(0, take));
        headBytes += take;
        if (take < chunk.byteLength) {
          const rest = chunk.subarray(take);
          tailChunks.push(rest);
          tailBytes += rest.byteLength;
        }
      } else {
        tailChunks.push(chunk);
        tailBytes += chunk.byteLength;
      }
      while (tailBytes > MAX_TAIL_BYTES && tailChunks.length > 1) {
        const dropped = tailChunks.shift()!;
        tailBytes -= dropped.byteLength;
      }
      if (tailBytes > MAX_TAIL_BYTES && tailChunks.length === 1) {
        const only = tailChunks[0]!;
        tailChunks[0] = only.subarray(only.byteLength - MAX_TAIL_BYTES);
        tailBytes = MAX_TAIL_BYTES;
      }
    });

    let settled = false;
    let aborted = false;
    let abortTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (err?: unknown, result?: { code: number | null; stderr: string }) => {
      if (settled) return;
      settled = true;
      if (abortTimer) clearTimeout(abortTimer);
      signal?.removeEventListener("abort", onAbort);
      if (err !== undefined) reject(err);
      else resolve(result!);
    };

    const onAbort = () => {
      aborted = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Child may already have exited.
      }
      // Wait briefly for `close` so Windows releases output file handles before callers delete temp dirs.
      abortTimer = setTimeout(() => {
        finish(new PubKitError("cancelled", "Video preparation cancelled."));
      }, 2_000);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (cause) => {
      if (aborted) {
        finish(new PubKitError("cancelled", "Video preparation cancelled."));
      } else {
        finish(new PubKitError("media.processingFailed", `Failed to launch ffmpeg: ${cause.message}`, { cause }));
      }
    });
    child.on("close", (code) => {
      if (aborted) {
        finish(new PubKitError("cancelled", "Video preparation cancelled."));
      } else {
        const combined =
          tailChunks.length > 0
            ? Buffer.concat([...headChunks, Buffer.from("\n"), ...tailChunks]).toString("utf8")
            : Buffer.concat(headChunks).toString("utf8");
        finish(undefined, { code, stderr: combined });
      }
    });
  });
}

/** Parses FFmpeg's `-hide_banner -i <file>` stderr banner into duration, upright dimensions, and metadata flags. */
export function parseFfmpegProbeStderr(stderr: string): VideoProbeInfo {
  let durationSec: number | undefined;
  const durMatch = /Duration:\s*(\d{2,}):(\d{2}):(\d{2}(?:\.\d+)?)/i.exec(stderr);
  if (durMatch) {
    const hours = Number(durMatch[1]);
    const mins = Number(durMatch[2]);
    const secs = Number(durMatch[3]);
    if (Number.isFinite(hours) && Number.isFinite(mins) && Number.isFinite(secs)) {
      durationSec = hours * 3600 + mins * 60 + secs;
    }
  }

  let width: number | undefined;
  let height: number | undefined;
  const videoLines = stderr.match(/Stream #\d+:\d+[^\n]*Video:[^\n]+/gi) ?? [];
  const videoLine = videoLines.find((line) => !/\(attached pic\)/i.test(line));
  if (videoLine) {
    const dimMatch = /\b(\d{2,5})x(\d{2,5})\b/.exec(videoLine);
    if (dimMatch) {
      width = Number(dimMatch[1]);
      height = Number(dimMatch[2]);
    }
  }

  // Respect displaymatrix 90/270-degree rotation when reporting upright dimensions.
  const rotMatch = /rotation of\s*(-?\d+(?:\.\d+)?)\s*degrees/i.exec(stderr);
  if (rotMatch && width !== undefined && height !== undefined) {
    const deg = Math.abs(Math.round(Number(rotMatch[1]))) % 180;
    if (deg === 90) {
      const tmp = width;
      width = height;
      height = tmp;
    }
  }

  const hasAudio = /Stream #\d+:\d+[^\n]*Audio:/i.test(stderr);
  const hasPrivacyMetadata =
    /^\s+(?:location(?:-[a-z0-9_]+)?|com\.apple\.quicktime\.location(?:\.ISO6709)?|creation_time)\s*:/im.test(stderr);

  return {
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    hasAudio,
    hasPrivacyMetadata,
  };
}

export async function inspectOutboundVideo(
  filePath: string,
  options?: { ffmpegPath?: string; signal?: AbortSignal },
): Promise<VideoProbeInfo> {
  const ffmpegBin = resolveFfmpegBinary(options?.ffmpegPath);
  const { stderr } = await runFfmpeg(ffmpegBin, ["-hide_banner", "-i", filePath], options?.signal);
  if (/No such file or directory/i.test(stderr)) {
    throw fsError(filePath, "inspecting video file", new Error(stderr.trim()));
  }
  return parseFfmpegProbeStderr(stderr);
}

export async function prepareOutboundVideo(
  filePath: string,
  options: PrepareOutboundVideoOptions = {},
): Promise<PreparedOutboundVideo> {
  if (options.rawMedia !== undefined && typeof options.rawMedia !== "boolean") {
    throw new PubKitError("args.invalid", `rawMedia must be a boolean (got ${typeof options.rawMedia}).`);
  }
  const rawMode = options.rawMedia === true;

  let fileInfo;
  try {
    fileInfo = await stat(filePath);
  } catch (cause) {
    throw fsError(filePath, "reading video for upload", cause);
  }

  const baseFilename = path.basename(filePath);
  if (rawMode) {
    if (options.maxBytes !== undefined && fileInfo.size > options.maxBytes) {
      throw new PubKitError(
        "validation.failed",
        `Video "${baseFilename}" (${fileInfo.size} bytes) exceeds platform limit (${options.maxBytes} bytes).`,
      );
    }
    return {
      path: filePath,
      bytes: fileInfo.size,
      mimeType: inferVideoMime(filePath),
      filename: baseFilename,
      sanitized: false,
      cleanup: async () => {},
    };
  }

  const probe = await inspectOutboundVideo(filePath, {
    ffmpegPath: options.ffmpegPath,
    signal: options.signal,
  });

  if (probe.width === undefined || probe.height === undefined) {
    throw new PubKitError(
      "media.processingFailed",
      `Video "${baseFilename}" does not contain a non-attached video stream.`,
    );
  }

  const ffmpegBin = resolveFfmpegBinary(options.ffmpegPath);
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pubkit-video-"));
  if (process.platform !== "win32") {
    await chmod(tmpDir, 0o700).catch(() => {});
  }
  const removeTmpDir = async () => {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  };

  let tmpPath = path.join(tmpDir, "sanitized.mp4");
  let outputExt = ".mp4";
  let outputMime = "video/mp4";

  const remuxArgs = (dest: string): string[] => [
    "-y",
    "-hide_banner",
    "-v",
    "error",
    "-i",
    filePath,
    "-map_metadata",
    "-1",
    "-map_metadata:s:v",
    "-1",
    "-map_metadata:s:a",
    "-1",
    "-map_chapters",
    "-1",
    "-map",
    "0:V",
    "-map",
    "0:a?",
    "-c",
    "copy",
    "-movflags",
    "+faststart",
    dest,
  ];

  let res: { code: number | null; stderr: string };
  try {
    res = await runFfmpeg(ffmpegBin, remuxArgs(tmpPath), options.signal);
    if (res.code !== 0 && options.allowMovFallback && path.extname(filePath).toLowerCase() === ".mov") {
      await rm(tmpPath, { force: true }).catch(() => {});
      tmpPath = path.join(tmpDir, "sanitized.mov");
      outputExt = ".mov";
      outputMime = "video/quicktime";
      res = await runFfmpeg(ffmpegBin, remuxArgs(tmpPath), options.signal);
    }
  } catch (err) {
    await removeTmpDir();
    throw err;
  }

  if (res.code !== 0) {
    await removeTmpDir();
    throw new PubKitError(
      "media.processingFailed",
      `Failed to strip metadata from video "${baseFilename}" via ffmpeg: ${res.stderr.trim() || `exit ${String(res.code)}`}`,
    );
  }

  let outStat;
  try {
    outStat = await stat(tmpPath);
  } catch (cause) {
    await removeTmpDir();
    throw fsError(tmpPath, "reading sanitized temporary video", cause);
  }

  if (outStat.size === 0) {
    await removeTmpDir();
    throw new PubKitError("media.processingFailed", `Sanitized video "${baseFilename}" produced 0 bytes.`);
  }

  if (options.maxBytes !== undefined && outStat.size > options.maxBytes) {
    await removeTmpDir();
    throw new PubKitError(
      "validation.failed",
      `Sanitized video "${baseFilename}" (${outStat.size} bytes) exceeds platform limit (${options.maxBytes} bytes).`,
    );
  }

  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    await removeTmpDir();
  };

  return {
    path: tmpPath,
    bytes: outStat.size,
    mimeType: outputMime,
    filename: replaceFilenameExt(baseFilename, outputExt),
    width: probe.width,
    height: probe.height,
    durationSec: probe.durationSec,
    sanitized: true,
    cleanup,
  };
}
