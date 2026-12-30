/**
 * Pure offline pre-flight validator for Meta Threads posts and carousels:
 * emoji UTF-8 byte length quirk, 5-unique-link cap, topic_tag syntax, and input field validation.
 */

import { normalizeText, segmentGraphemes, trimUrlTrailingPunct, utf8ByteLength } from "../../core/text.ts";
import type { ValidationIssue, ValidationResult } from "../../core/types.ts";
import type { ThreadsMediaType, ThreadsPostInput } from "./types.ts";

export const THREADS_MAX_TEXT_LENGTH = 500;
export const THREADS_MAX_UNIQUE_LINKS = 5;
export const THREADS_MAX_ALT_TEXT = 1_000;
export const THREADS_MAX_TOPIC_TAG = 50;
export const THREADS_MIN_CAROUSEL_ITEMS = 2;
export const THREADS_MAX_CAROUSEL_ITEMS = 20;

// Match actual emoji graphemes (pictographs, regional flags, keycap sequences, emoji presentation)
// without misclassifying plain text symbols (©, ™) or Indic ZWJ clusters.
const EMOJI_GRAPHEME_RE =
  /(?:\p{Emoji_Presentation}|[\u{1F1E6}-\u{1F1FF}]|\u20E3|(?:\p{Extended_Pictographic}[\uFE0F\u200D]))/u;

const URL_RE =
  /(?:https?:\/\/[^\s\u1100-\u11FF\u3000-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF\u{1F000}-\u{1FAFF}<>[\]"'`]+)|(?:(?<![@\w.])(?:[a-zA-Z0-9-]+\.)+(?:com|org|net|io|co|jp|dev|app|ai|edu|gov|me|tv|gg|xyz|news|info)(?:\.(?:uk|jp|au|nz|kr|in|za|br|mx|cn|tw|hk|sg))?(?![A-Za-z0-9-])(?:\/[^\s\u1100-\u11FF\u3000-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF\u{1F000}-\u{1FAFF}<>[\]"'`]*)?)/giu;

/**
 * Computes Meta Threads' documented 500-character length where emojis count as UTF-8 bytes
 * (e.g., 😀 = 4, flag 🇯🇵 = 8, ZWJ family 👨‍👩‍👧‍👦 = 25) while standard characters count as 1.
 */
export function countThreadsTextLength(normalizedText: string): number {
  let count = 0;
  for (const { segment } of segmentGraphemes(normalizedText)) {
    if (EMOJI_GRAPHEME_RE.test(segment)) {
      count += utf8ByteLength(segment);
    } else {
      count += Array.from(segment).length;
    }
  }
  return count;
}

function canonicalizeUrlKey(raw: string): string {
  const clean = trimUrlTrailingPunct(raw);
  if (!clean) return "";
  try {
    const parsed = new URL(/^https?:\/\//i.test(clean) ? clean : `https://${clean}`);
    // Preserve path/query case (youtu.be/Ab !== youtu.be/aB); normalize scheme + host only.
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return clean;
  }
}

export function extractUniqueLinks(text: string, linkAttachment?: string): string[] {
  const seen = new Set<string>();
  const matches = text.match(URL_RE) ?? [];
  for (const raw of matches) {
    const key = canonicalizeUrlKey(raw);
    if (key) seen.add(key);
  }
  if (linkAttachment?.trim()) {
    const key = canonicalizeUrlKey(linkAttachment.trim());
    if (key) seen.add(key);
  }
  return [...seen];
}

function isValidHttpsUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function inferThreadsMediaType(input: ThreadsPostInput): ThreadsMediaType {
  if (input.mediaType) return input.mediaType;
  if (input.carouselItems && input.carouselItems.length > 0) return "CAROUSEL";
  if (input.videoUrl) return "VIDEO";
  if (input.imageUrl) return "IMAGE";
  return "TEXT";
}

const ALLOWED_THREADS_POST_KEYS = new Set([
  "text",
  "mediaType",
  "imageUrl",
  "videoUrl",
  "altText",
  "linkAttachment",
  "topicTag",
  "replyToId",
  "quotePostId",
  "replyControl",
  "carouselItems",
  "autoPublishText",
]);
const ALLOWED_THREADS_CAROUSEL_ITEM_KEYS = new Set([
  "mediaType",
  "imageUrl",
  "videoUrl",
  "altText",
]);

export function validateThreadsPost(input: ThreadsPostInput): ValidationResult {
  const issues: ValidationIssue[] = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {
      valid: false,
      normalizedText: "",
      issues: [
        {
          severity: "error",
          code: "threads.input.invalid",
          field: "input",
          message: "Threads post input must be a JSON object.",
        },
      ],
      metrics: { effectiveLength: 0, maxLength: THREADS_MAX_TEXT_LENGTH, uniqueLinks: 0, maxUniqueLinks: THREADS_MAX_UNIQUE_LINKS, mediaType: "TEXT" },
    };
  }
  for (const [key, val] of Object.entries(input as unknown as Record<string, unknown>)) {
    if (val !== undefined && !ALLOWED_THREADS_POST_KEYS.has(key)) {
      issues.push({
        severity: "error",
        code: "threads.input.unsupportedField",
        field: key,
        message: `Unsupported Threads post field "${key}".`,
      });
    }
  }
  const normalizedText = normalizeText(input.text ?? "");
  const mediaType = inferThreadsMediaType(input);
  const effectiveLength = countThreadsTextLength(normalizedText);
  const uniqueLinks = extractUniqueLinks(normalizedText, input.linkAttachment);
  const textChanged = normalizedText !== (input.text ?? "");

  if (textChanged) {
    issues.push({
      severity: "warning",
      code: "threads.text.normalized",
      field: "text",
      message: "Text will be normalized to NFC + LF before submission.",
    });
  }

  // Reject conflicting media inputs.
  const suppliedMediaCount =
    (input.imageUrl ? 1 : 0) +
    (input.videoUrl ? 1 : 0) +
    ((input.carouselItems?.length ?? 0) > 0 ? 1 : 0);
  if (suppliedMediaCount > 1) {
    issues.push({
      severity: "error",
      code: "threads.media.conflictingInputs",
      field: "mediaType",
      message: "Specify at most one of imageUrl, videoUrl, or carouselItems.",
    });
  }
  if (input.mediaType === "TEXT" && suppliedMediaCount > 0) {
    issues.push({
      severity: "error",
      code: "threads.media.conflictingInputs",
      field: "mediaType",
      message: 'mediaType "TEXT" cannot be combined with imageUrl, videoUrl, or carouselItems.',
    });
  }

  if (mediaType === "TEXT" && normalizedText.trim().length === 0) {
    issues.push({
      severity: "error",
      code: "threads.text.empty",
      field: "text",
      message: "TEXT post requires non-empty text.",
    });
  }

  if (effectiveLength > THREADS_MAX_TEXT_LENGTH) {
    issues.push({
      severity: "error",
      code: "threads.text.maxLength",
      field: "text",
      message: `Threads text length ${effectiveLength} exceeds 500-unit limit (emojis count as UTF-8 bytes).`,
    });
  }

  if (uniqueLinks.length > THREADS_MAX_UNIQUE_LINKS) {
    issues.push({
      severity: "error",
      code: "threads.links.maxUnique",
      field: "text",
      message: `Found ${uniqueLinks.length} unique links; Threads rejects > ${THREADS_MAX_UNIQUE_LINKS} (THREADS_API__LINK_LIMIT_EXCEEDED).`,
    });
  }

  if (input.linkAttachment !== undefined) {
    if (!isValidHttpsUrl(input.linkAttachment)) {
      issues.push({
        severity: "error",
        code: "threads.linkAttachment.invalidUrl",
        field: "linkAttachment",
        message: "linkAttachment must be a valid https:// URL.",
      });
    }
    if (mediaType !== "TEXT") {
      issues.push({
        severity: "error",
        code: "threads.linkAttachment.textOnly",
        field: "linkAttachment",
        message: "linkAttachment is only supported on TEXT posts.",
      });
    }
  }

  if (input.topicTag !== undefined) {
    const tag = input.topicTag.trim();
    if (tag.length === 0 || tag.length > THREADS_MAX_TOPIC_TAG) {
      issues.push({
        severity: "error",
        code: "threads.topicTag.length",
        field: "topicTag",
        message: `topicTag must be 1–${THREADS_MAX_TOPIC_TAG} characters.`,
      });
    }
    if (/[.&]/.test(tag)) {
      issues.push({
        severity: "error",
        code: "threads.topicTag.forbiddenChar",
        field: "topicTag",
        message: 'topicTag cannot contain "." or "&".',
      });
    }
  }

  if (input.altText !== undefined && Array.from(input.altText).length > THREADS_MAX_ALT_TEXT) {
    issues.push({
      severity: "error",
      code: "threads.altText.maxLength",
      field: "altText",
      message: `altText exceeds ${THREADS_MAX_ALT_TEXT} characters.`,
    });
  }

  if (mediaType === "IMAGE" && (!input.imageUrl || !isValidHttpsUrl(input.imageUrl))) {
    issues.push({
      severity: "error",
      code: "threads.imageUrl.invalid",
      field: "imageUrl",
      message: "IMAGE post requires a publicly reachable https:// imageUrl.",
    });
  }
  if (mediaType === "VIDEO" && (!input.videoUrl || !isValidHttpsUrl(input.videoUrl))) {
    issues.push({
      severity: "error",
      code: "threads.videoUrl.invalid",
      field: "videoUrl",
      message: "VIDEO post requires a publicly reachable https:// videoUrl.",
    });
  }
  if (mediaType === "CAROUSEL") {
    const items = input.carouselItems ?? [];
    if (items.length < THREADS_MIN_CAROUSEL_ITEMS || items.length > THREADS_MAX_CAROUSEL_ITEMS) {
      issues.push({
        severity: "error",
        code: "threads.carousel.count",
        field: "carouselItems",
        message: `Carousel requires ${THREADS_MIN_CAROUSEL_ITEMS}–${THREADS_MAX_CAROUSEL_ITEMS} items (got ${items.length}).`,
      });
    }
    for (let i = 0; i < items.length; i += 1) {
      const c = items[i];
      if (!c || typeof c !== "object" || Array.isArray(c)) {
        issues.push({
          severity: "error",
          code: "threads.carousel.invalidItem",
          field: `carouselItems[${i}]`,
          message: `Carousel item ${i} must be a JSON object.`,
        });
        continue;
      }
      for (const [key, val] of Object.entries(c as unknown as Record<string, unknown>)) {
        if (val !== undefined && !ALLOWED_THREADS_CAROUSEL_ITEM_KEYS.has(key)) {
          issues.push({
            severity: "error",
            code: "threads.input.unsupportedField",
            field: `carouselItems[${i}].${key}`,
            message: `Unsupported Threads carousel item field "${key}".`,
          });
        }
      }
      if (c.mediaType !== "IMAGE" && c.mediaType !== "VIDEO") {
        issues.push({
          severity: "error",
          code: "threads.carousel.invalidMediaType",
          field: `carouselItems[${i}].mediaType`,
          message: `Carousel item ${i} mediaType must be "IMAGE" or "VIDEO".`,
        });
        continue;
      }
      const url = c.mediaType === "IMAGE" ? c.imageUrl : c.videoUrl;
      if (!url || !isValidHttpsUrl(url)) {
        issues.push({
          severity: "error",
          code: "threads.carousel.itemUrlInvalid",
          field: `carouselItems[${i}]`,
          message: `Carousel item ${i} (${c.mediaType}) requires a valid https:// URL.`,
        });
      }
      if (c.altText && Array.from(c.altText).length > THREADS_MAX_ALT_TEXT) {
        issues.push({
          severity: "error",
          code: "threads.carousel.altTooLong",
          field: `carouselItems[${i}].altText`,
          message: `Carousel item ${i} altText exceeds ${THREADS_MAX_ALT_TEXT} characters.`,
        });
      }
    }
  }

  return {
    valid: !issues.some((i) => i.severity === "error"),
    normalizedText,
    issues,
    metrics: {
      effectiveLength,
      maxLength: THREADS_MAX_TEXT_LENGTH,
      uniqueLinks: uniqueLinks.length,
      maxUniqueLinks: THREADS_MAX_UNIQUE_LINKS,
      mediaType,
    },
  };
}
