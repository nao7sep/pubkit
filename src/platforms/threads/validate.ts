/**
 * Pure offline pre-flight validator for Meta Threads posts, carousels, polls, text attachments,
 * emoji UTF-8 byte length quirk, 5-unique-link cap, and topic_tag syntax.
 */

import {
  normalizeText,
  utf8ByteLength,
  type ValidationIssue,
  type ValidationResult,
} from "../../core/index.ts";
import type { ThreadsMediaType, ThreadsPostInput } from "./types.ts";

export const THREADS_MAX_TEXT_LENGTH = 500;
export const THREADS_MAX_UNIQUE_LINKS = 5;
export const THREADS_MAX_ALT_TEXT = 1_000;
export const THREADS_MAX_TOPIC_TAG = 50;
export const THREADS_MAX_TEXT_ATTACHMENT = 10_000;
export const THREADS_MIN_CAROUSEL_ITEMS = 2;
export const THREADS_MAX_CAROUSEL_ITEMS = 20;
export const THREADS_MAX_SPOILER_ENTITIES = 10;
export const THREADS_MAX_POLL_OPTION = 25;

const GRAPHEME_SEG = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const EMOJI_RE = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}]/u;
const URL_RE = /https?:\/\/[^\s<>()[\]"']+/gi;

/**
 * Computes Meta Threads' documented 500-character length where emojis count as UTF-8 bytes
 * (e.g., 😀 = 4, flag 🇯🇵 = 8, ZWJ family 👨‍👩‍👧‍👦 = 25) while standard characters count as 1.
 */
export function countThreadsTextLength(normalizedText: string): number {
  let count = 0;
  for (const { segment } of GRAPHEME_SEG.segment(normalizedText)) {
    if (EMOJI_RE.test(segment) || segment.includes("\uFE0F") || segment.includes("\u200D")) {
      count += utf8ByteLength(segment);
    } else {
      count += Array.from(segment).length;
    }
  }
  return count;
}

export function extractUniqueLinks(text: string, linkAttachment?: string): string[] {
  const seen = new Set<string>();
  const matches = text.match(URL_RE) ?? [];
  for (const raw of matches) {
    const clean = raw.replace(/[.,;:!?)'"\]}]+$/, "");
    if (clean) seen.add(clean.toLowerCase());
  }
  if (linkAttachment?.trim()) {
    seen.add(linkAttachment.trim().toLowerCase());
  }
  return [...seen];
}

/**
 * Strips the trailing `#_` fragment Meta appends to Threads OAuth callback authorization codes.
 */
export function stripThreadsOAuthFragment(code: string): string {
  return code.trim().replace(/#_$/, "");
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

export function validateThreadsPost(input: ThreadsPostInput): ValidationResult {
  const issues: ValidationIssue[] = [];
  const normalizedText = normalizeText(input.text ?? "");
  const mediaType = inferThreadsMediaType(input);
  const effectiveLength = countThreadsTextLength(normalizedText);
  const uniqueLinks = extractUniqueLinks(normalizedText, input.linkAttachment);

  if (normalizedText !== (input.text ?? "")) {
    issues.push({
      severity: "warning",
      code: "threads.text.normalized",
      field: "text",
      message: "Text will be normalized to NFC + LF before submission.",
    });
  }

  if (mediaType === "TEXT" && normalizedText.trim().length === 0 && !input.textAttachment && !input.pollAttachment) {
    issues.push({
      severity: "error",
      code: "threads.text.empty",
      field: "text",
      message: "TEXT post requires non-empty text, textAttachment, or pollAttachment.",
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

  // Media URL checks
  if (mediaType === "IMAGE") {
    if (!input.imageUrl || !isValidHttpsUrl(input.imageUrl)) {
      issues.push({
        severity: "error",
        code: "threads.imageUrl.invalid",
        field: "imageUrl",
        message: "IMAGE post requires a publicly reachable https:// imageUrl.",
      });
    }
  }
  if (mediaType === "VIDEO") {
    if (!input.videoUrl || !isValidHttpsUrl(input.videoUrl)) {
      issues.push({
        severity: "error",
        code: "threads.videoUrl.invalid",
        field: "videoUrl",
        message: "VIDEO post requires a publicly reachable https:// videoUrl.",
      });
    }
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
      const c = items[i]!;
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

  // Text attachment
  if (input.textAttachment) {
    if (mediaType !== "TEXT") {
      issues.push({
        severity: "error",
        code: "threads.textAttachment.textOnly",
        field: "textAttachment",
        message: "textAttachment is only valid on TEXT posts.",
      });
    }
    const plainLen = Array.from(input.textAttachment.plaintext).length;
    if (plainLen === 0 || plainLen > THREADS_MAX_TEXT_ATTACHMENT) {
      issues.push({
        severity: "error",
        code: "threads.textAttachment.length",
        field: "textAttachment.plaintext",
        message: `textAttachment.plaintext must be 1–${THREADS_MAX_TEXT_ATTACHMENT} characters (got ${plainLen}).`,
      });
    }
    if (input.textAttachment.textWithStylingInfo) {
      const sorted = [...input.textAttachment.textWithStylingInfo].sort((a, b) => a.offset - b.offset);
      for (let i = 0; i < sorted.length; i += 1) {
        const s = sorted[i]!;
        if (s.offset < 0 || s.length <= 0 || s.offset + s.length > plainLen) {
          issues.push({
            severity: "error",
            code: "threads.textAttachment.stylingRange",
            field: `textAttachment.textWithStylingInfo[${i}]`,
            message: "textAttachment styling range is out of bounds.",
          });
        }
        if (i > 0 && s.offset < sorted[i - 1]!.offset + sorted[i - 1]!.length) {
          issues.push({
            severity: "error",
            code: "threads.textAttachment.stylingOverlap",
            field: `textAttachment.textWithStylingInfo[${i}]`,
            message: "textAttachment styling ranges must not overlap.",
          });
        }
      }
    }
  }

  // Poll attachment
  if (input.pollAttachment) {
    if (mediaType !== "TEXT" || input.textAttachment) {
      issues.push({
        severity: "error",
        code: "threads.poll.mutuallyExclusive",
        field: "pollAttachment",
        message: "pollAttachment is mutually exclusive with media, carousel, and textAttachment.",
      });
    }
    const opts = [
      input.pollAttachment.optionA,
      input.pollAttachment.optionB,
      input.pollAttachment.optionC,
      input.pollAttachment.optionD,
    ].filter((o): o is string => o !== undefined);
    if (opts.length < 2) {
      issues.push({
        severity: "error",
        code: "threads.poll.minOptions",
        field: "pollAttachment",
        message: "Poll requires at least optionA and optionB.",
      });
    }
    for (let i = 0; i < opts.length; i += 1) {
      const len = Array.from(opts[i]!.trim()).length;
      if (len === 0 || len > THREADS_MAX_POLL_OPTION) {
        issues.push({
          severity: "error",
          code: "threads.poll.optionLength",
          field: `pollAttachment.option${i}`,
          message: `Poll option must be 1–${THREADS_MAX_POLL_OPTION} characters.`,
        });
      }
    }
  }

  // Text spoiler entities
  if (input.textEntities) {
    if (input.textEntities.length > THREADS_MAX_SPOILER_ENTITIES) {
      issues.push({
        severity: "error",
        code: "threads.textEntities.maxCount",
        field: "textEntities",
        message: `At most ${THREADS_MAX_SPOILER_ENTITIES} textEntities are allowed.`,
      });
    }
    const textLen = Array.from(normalizedText).length;
    for (let i = 0; i < input.textEntities.length; i += 1) {
      const e = input.textEntities[i]!;
      if (e.offset < 0 || e.length <= 0 || e.offset + e.length > textLen) {
        issues.push({
          severity: "error",
          code: "threads.textEntities.outOfBounds",
          field: `textEntities[${i}]`,
          message: "textEntities spoiler offset/length exceeds normalized text bounds.",
        });
      }
    }
  }

  // Ghost post constraints
  if (input.isGhostPost) {
    if (mediaType !== "TEXT" || input.replyToId) {
      issues.push({
        severity: "error",
        code: "threads.ghostPost.invalid",
        field: "isGhostPost",
        message: "Ghost posts must be top-level TEXT posts (no replies or media embeds).",
      });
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
