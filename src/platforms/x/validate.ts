/**
 * Pure offline pre-flight validator for X API v2 posts, threads, media constraints,
 * 2026 Pay-Per-Use estimated cost warnings, and search queries.
 */

import { statSync } from "node:fs";
import path from "node:path";
import { normalizeText, segmentGraphemes, trimUrlTrailingPunct } from "../../core/text.ts";
import type { ValidationIssue, ValidationResult } from "../../core/types.ts";
import type { XMediaCategory, XMediaInput, XPostInput } from "./types.ts";

export const X_STANDARD_MAX_WEIGHTED = 280;
export const X_LONG_FORM_MAX_WEIGHTED = 25_000;
export const X_TCO_URL_LENGTH = 23;
export const X_MAX_ALT_TEXT = 1_000;
export const X_MAX_IMAGES = 4;
export const X_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const X_MAX_GIF_BYTES = 15 * 1024 * 1024;
export const X_MAX_VIDEO_BYTES = 512 * 1024 * 1024;

// 2026 Pay-Per-Use indicative rates (USD)
export const X_PPU_POST_NO_URL_USD = 0.015;
export const X_PPU_POST_WITH_URL_USD = 0.2;
export const X_PPU_MEDIA_METADATA_USD = 0.005;

// Matches actual emoji graphemes (pictographs, regional flags, keycap sequences) while excluding
// plain Latin/BMP text symbols like © (U+00A9) and ® (U+00AE) unless paired with U+FE0F.
const EMOJI_GRAPHEME_RE = /(?:\p{Emoji_Presentation}|[\u{1F1E6}-\u{1F1FF}]|\u20E3|(?:\p{Extended_Pictographic}\uFE0F))/u;

// Matches explicit http(s):// URLs (even immediately after Japanese/CJK text) and bare domains
// with a proper TLD end boundary (so `vite.config.ts` does not match `vite.co`, and `example.co.uk/a` matches in full).
const URL_SPAN_RE =
  /(?:(?<![A-Za-z0-9_])https?:\/\/[^\s\u1100-\u11FF\u3000-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF\u{1F000}-\u{1FAFF}<>[\]"'`]+)|(?:(?<![@\w.])(?:[a-zA-Z0-9-]+\.)+(?:com|org|net|io|co|jp|dev|app|ai|edu|gov|me|tv|gg|xyz|news|info)(?:\.(?:uk|jp|au|nz|kr|in|za|br|mx|cn|tw|hk|sg))?(?![A-Za-z0-9-])(?:\/[^\s\u1100-\u11FF\u3000-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF\u{1F000}-\u{1FAFF}<>[\]"'`]*)?)/giu;

export interface XWeightedLengthResult {
  weightedLength: number;
  urls: string[];
  normalizedText: string;
}

function isWeightOneCodePoint(cp: number): boolean {
  return (
    (cp >= 0x0000 && cp <= 0x10ff) ||
    (cp >= 0x2000 && cp <= 0x200d) ||
    (cp >= 0x2010 && cp <= 0x201f) ||
    (cp >= 0x2032 && cp <= 0x2037)
  );
}

/**
 * Computes X `twitter-text` v3 weighted character length:
 * - Normalizes CRLF/bare CR -> LF, Unicode NFC, and trims trailing whitespace.
 * - Counts every explicit or bare-domain URL as a flat 23 weighted characters (`t.co`).
 * - Counts every emoji grapheme cluster (including ZWJ / flags / keycaps) as 2 weighted characters.
 * - Counts weight 1 for Latin/general punctuation ranges and weight 2 for CJK/other code points.
 */
export function computeXWeightedLength(rawText: string): XWeightedLengthResult {
  const normalizedText = normalizeText(rawText, { trimTrailingWhitespace: true });
  const urls: string[] = [];

  let remaining = "";
  let lastIndex = 0;
  URL_SPAN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_SPAN_RE.exec(normalizedText)) !== null) {
    const rawUrl = match[0];
    const cleanUrl = trimUrlTrailingPunct(rawUrl);
    if (!cleanUrl) continue;
    const urlStart = match.index;
    remaining += normalizedText.slice(lastIndex, urlStart);
    urls.push(cleanUrl);
    lastIndex = urlStart + cleanUrl.length;
  }
  remaining += normalizedText.slice(lastIndex);

  let weightedLength = urls.length * X_TCO_URL_LENGTH;

  for (const { segment } of segmentGraphemes(remaining)) {
    if (EMOJI_GRAPHEME_RE.test(segment)) {
      weightedLength += 2;
      continue;
    }
    for (const ch of segment) {
      const cp = ch.codePointAt(0)!;
      weightedLength += isWeightOneCodePoint(cp) ? 1 : 2;
    }
  }

  return { weightedLength, urls, normalizedText };
}

export function inferXMediaCategory(filePath: string, explicit?: XMediaCategory): XMediaCategory | null {
  if (explicit) return explicit;
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg" || ext === ".png" || ext === ".webp") return "tweet_image";
  if (ext === ".gif") return "tweet_gif";
  if (ext === ".mp4" || ext === ".mov") return "tweet_video";
  return null;
}

export function validateXPost(
  input: XPostInput,
  options: { checkFiles?: boolean } = {},
): ValidationResult {
  const checkFiles = options.checkFiles ?? true;
  const issues: ValidationIssue[] = [];

  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {
      valid: false,
      normalizedText: "",
      issues: [
        {
          severity: "error",
          code: "x.input.invalid",
          field: "input",
          message: "X post input must be a JSON object.",
        },
      ],
      metrics: {
        weightedLength: 0,
        maxWeighted: X_STANDARD_MAX_WEIGHTED,
        urlCount: 0,
        mediaCount: 0,
        hasPoll: false,
      },
    };
  }

  if (input.rawMedia !== undefined && typeof input.rawMedia !== "boolean") {
    issues.push({
      severity: "error",
      code: "x.rawMedia.invalid",
      field: "rawMedia",
      message: `rawMedia must be a boolean (got ${typeof input.rawMedia}).`,
    });
  }

  const { weightedLength, urls, normalizedText } = computeXWeightedLength(input.text ?? "");
  const maxWeighted = input.longForm ? X_LONG_FORM_MAX_WEIGHTED : X_STANDARD_MAX_WEIGHTED;
  const hasMedia = (input.media?.length ?? 0) > 0;
  const hasPoll = Boolean(input.poll);

  if (normalizedText.length === 0 && !hasMedia && !input.quoteTweetId) {
    issues.push({
      severity: "error",
      code: "x.text.empty",
      field: "text",
      message: "Post text cannot be empty unless media or a quoted post is attached.",
    });
  }

  if (weightedLength > maxWeighted) {
    issues.push({
      severity: "error",
      code: "x.text.tooLong",
      field: "text",
      message: `Weighted length ${weightedLength} exceeds limit ${maxWeighted}${input.longForm ? " (long-form)" : " (standard)"}.`,
    });
  }

  if ((input.text ?? "") !== normalizedText) {
    issues.push({
      severity: "warning",
      code: "x.text.normalized",
      field: "text",
      message: "Input text will be normalized (NFC, LF line endings, trimmed trailing whitespace) before submission.",
    });
  }

  if (urls.length > 0) {
    issues.push({
      severity: "warning",
      code: "x.billing.urlSurcharge",
      field: "text",
      message: `Post contains ${urls.length} URL(s); X Pay-Per-Use bills URL-bearing posts at ~$${X_PPU_POST_WITH_URL_USD.toFixed(3)} vs $${X_PPU_POST_NO_URL_USD.toFixed(3)} without URLs.`,
    });
  }

  if (input.quoteTweetId) {
    issues.push({
      severity: "warning",
      code: "x.tier.quoteEnterpriseOnly",
      field: "quoteTweetId",
      message: "quote_tweet_id is restricted to Enterprise tiers on X API v2 (self-serve tiers return 403).",
    });
  }

  if (input.poll) {
    if (hasMedia || input.quoteTweetId) {
      issues.push({
        severity: "error",
        code: "x.poll.mutuallyExclusive",
        field: "poll",
        message: "Poll cannot be combined with media or quoteTweetId.",
      });
    }
    if (input.poll.options.length < 2 || input.poll.options.length > 4) {
      issues.push({
        severity: "error",
        code: "x.poll.optionCount",
        field: "poll.options",
        message: "Poll requires between 2 and 4 options.",
      });
    }
    for (let i = 0; i < input.poll.options.length; i += 1) {
      const rawOpt = input.poll.options[i];
      if (typeof rawOpt !== "string") {
        issues.push({
          severity: "error",
          code: "x.poll.optionInvalid",
          field: `poll.options[${i}]`,
          message: `Poll option #${i + 1} must be a string.`,
        });
        continue;
      }
      const opt = rawOpt.trim();
      if (opt.length < 1 || Array.from(opt).length > 25) {
        issues.push({
          severity: "error",
          code: "x.poll.optionLength",
          field: `poll.options[${i}]`,
          message: `Poll option #${i + 1} must be 1–25 characters.`,
        });
      }
    }
    if (
      !Number.isInteger(input.poll.durationMinutes) ||
      input.poll.durationMinutes < 5 ||
      input.poll.durationMinutes > 10_080
    ) {
      issues.push({
        severity: "error",
        code: "x.poll.duration",
        field: "poll.durationMinutes",
        message: "Poll durationMinutes must be an integer between 5 and 10080 (7 days).",
      });
    }
  }

  let altCount = 0;
  if (input.media && input.media.length > 0) {
    altCount = validateMediaList(input.media, checkFiles, input.rawMedia === true, issues);
  }

  const basePostCost = urls.length > 0 ? X_PPU_POST_WITH_URL_USD : X_PPU_POST_NO_URL_USD;
  const estimatedCostUsd = Number((basePostCost + altCount * X_PPU_MEDIA_METADATA_USD).toFixed(4));

  return {
    valid: !issues.some((i) => i.severity === "error"),
    normalizedText,
    issues,
    metrics: {
      weightedLength,
      maxWeighted,
      urlCount: urls.length,
      mediaCount: input.media?.length ?? 0,
      hasPoll,
    },
    estimatedCostUsd,
  };
}

function validateMediaList(
  media: readonly XMediaInput[],
  checkFiles: boolean,
  rawMedia: boolean,
  issues: ValidationIssue[],
): number {
  const categories = new Set<XMediaCategory>();
  let altCount = 0;

  for (let i = 0; i < media.length; i += 1) {
    const item = media[i];
    if (!item || typeof item !== "object" || Array.isArray(item) || typeof item.path !== "string") {
      issues.push({
        severity: "error",
        code: "x.media.invalidItem",
        field: `media[${i}]`,
        message: `media[${i}] must be an object with a string path.`,
      });
      continue;
    }
    if (item.altText !== undefined && typeof item.altText !== "string") {
      issues.push({
        severity: "error",
        code: "x.media.altInvalid",
        field: `media[${i}].altText`,
        message: `media[${i}].altText must be a string.`,
      });
    } else if (typeof item.altText === "string" && item.altText.trim().length > 0) {
      altCount += 1;
    }
    const cat = inferXMediaCategory(item.path, item.mediaCategory);
    if (!cat) {
      issues.push({
        severity: "error",
        code: "x.media.unsupportedFormat",
        field: `media[${i}].path`,
        message: `Unsupported media file extension: ${item.path} (supported: jpg, jpeg, png, webp, gif, mp4, mov).`,
      });
      continue;
    }
    categories.add(cat);

    if (typeof item.altText === "string" && Array.from(item.altText).length > X_MAX_ALT_TEXT) {
      issues.push({
        severity: "error",
        code: "x.media.altTooLong",
        field: `media[${i}].altText`,
        message: `altText exceeds ${X_MAX_ALT_TEXT} characters.`,
      });
    }

    if (checkFiles) {
      try {
        const info = statSync(item.path);
        const maxBytes =
          cat === "tweet_image"
            ? X_MAX_IMAGE_BYTES
            : cat === "tweet_gif"
              ? X_MAX_GIF_BYTES
              : X_MAX_VIDEO_BYTES;
        if (info.size === 0) {
          issues.push({
            severity: "error",
            code: "x.media.emptyFile",
            field: `media[${i}].path`,
            message: `Media file is empty: ${item.path}`,
          });
        } else if (info.size > maxBytes) {
          if (cat === "tweet_image" && !rawMedia) {
            issues.push({
              severity: "warning",
              code: "x.media.willOptimize",
              field: `media[${i}].path`,
              message: `Image file (${info.size} bytes) exceeds ${maxBytes} bytes and will be sanitized and resized to fit on upload (pass --raw-media to skip).`,
            });
          } else {
            issues.push({
              severity: "error",
              code: "x.media.tooLarge",
              field: `media[${i}].path`,
              message: `Media file (${info.size} bytes) exceeds ${cat} limit (${maxBytes} bytes): ${item.path}`,
            });
          }
        }
      } catch {
        issues.push({
          severity: "error",
          code: "x.media.notFound",
          field: `media[${i}].path`,
          message: `Media file not found: ${item.path}`,
        });
      }
    }
  }

  if (categories.size > 1) {
    issues.push({
      severity: "error",
      code: "x.media.mixedTypesNotAllowed",
      field: "media",
      message: "X API v2 does not allow mixing images, GIFs, and videos in one post.",
    });
  } else if (categories.has("tweet_image") && media.length > X_MAX_IMAGES) {
    issues.push({
      severity: "error",
      code: "x.media.tooManyImages",
      field: "media",
      message: `At most ${X_MAX_IMAGES} images may be attached to one post (got ${media.length}).`,
    });
  } else if ((categories.has("tweet_gif") || categories.has("tweet_video")) && media.length > 1) {
    issues.push({
      severity: "error",
      code: "x.media.singleGifOrVideo",
      field: "media",
      message: "At most 1 GIF or 1 video may be attached to one post.",
    });
  }

  return altCount;
}

const UNSUPPORTED_V2_SEARCH_OP_RE = /\b(min_faves|min_retweets|min_replies):/i;

export function validateXSearchQuery(query: string, options: { archive?: boolean } = {}): ValidationResult {
  const issues: ValidationIssue[] = [];
  const trimmed = query.trim();
  const maxLen = options.archive ? 1_024 : 512;

  if (!trimmed) {
    issues.push({
      severity: "error",
      code: "x.search.emptyQuery",
      field: "query",
      message: "Search query must be non-empty.",
    });
  }
  if (trimmed.length > maxLen) {
    issues.push({
      severity: "error",
      code: "x.search.queryTooLong",
      field: "query",
      message: `Search query length ${trimmed.length} exceeds ${maxLen} characters.`,
    });
  }
  const unsupported = UNSUPPORTED_V2_SEARCH_OP_RE.exec(trimmed);
  if (unsupported) {
    issues.push({
      severity: "error",
      code: "x.search.unsupportedOperator",
      field: "query",
      message: `Operator "${unsupported[1]}:" is not supported by X API v2; fetch public_metrics and filter client-side with a bounded --max-items cap.`,
    });
  }

  return {
    valid: !issues.some((i) => i.severity === "error"),
    normalizedText: trimmed,
    issues,
  };
}
