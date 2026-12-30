/**
 * Pure offline pre-flight validator for Bluesky AT Protocol posts, embeds, facets, and input fields.
 */

import { statSync } from "node:fs";
import path from "node:path";
import { countGraphemes, normalizeText, utf8ByteLength } from "../../core/text.ts";
import type { ValidationIssue, ValidationResult } from "../../core/types.ts";
import { validateBlueskyFacets } from "./facets.ts";
import type { BlueskyPostInput } from "./types.ts";

export const BSKY_MAX_GRAPHEMES = 300;
export const BSKY_MAX_UTF8_BYTES = 3_000;
export const BSKY_MAX_IMAGES = 4;
export const BSKY_MAX_IMAGE_BYTES = 2_000_000; // 2 MB decimal (Lexicon)
export const BSKY_MAX_EXTERNAL_THUMB_BYTES = 1_000_000; // 1 MB decimal (external.json asymmetry!)
export const BSKY_MAX_VIDEO_BYTES = 300_000_000; // 300 MB decimal
export const BSKY_MAX_CAPTION_BYTES = 20_000;
export const BSKY_MAX_CAPTIONS = 20;
export const BSKY_MAX_LANGS = 3;
export const BSKY_MAX_TAGS = 8;

const SUPPORTED_IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif"]);

const ALLOWED_BLUESKY_POST_KEYS = new Set([
  "text",
  "langs",
  "tags",
  "labels",
  "facets",
  "autoFacets",
  "reply",
  "quote",
  "images",
  "video",
  "external",
  "rkey",
  "createdAt",
  "rawMedia",
]);

export function validateBlueskyPost(
  input: BlueskyPostInput,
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
          code: "bluesky.input.invalid",
          field: "input",
          message: "Bluesky post input must be a JSON object.",
        },
      ],
      metrics: { graphemes: 0, maxGraphemes: BSKY_MAX_GRAPHEMES, utf8Bytes: 0, maxUtf8Bytes: BSKY_MAX_UTF8_BYTES },
    };
  }
  for (const [key, val] of Object.entries(input as unknown as Record<string, unknown>)) {
    if (val !== undefined && !ALLOWED_BLUESKY_POST_KEYS.has(key)) {
      issues.push({
        severity: "error",
        code: "bluesky.input.unsupportedField",
        field: key,
        message: `Unsupported Bluesky post field "${key}".`,
      });
    }
  }

  if (input.rawMedia !== undefined && typeof input.rawMedia !== "boolean") {
    issues.push({
      severity: "error",
      code: "bluesky.rawMedia.invalid",
      field: "rawMedia",
      message: `rawMedia must be a boolean (got ${typeof input.rawMedia}).`,
    });
  }

  const normalizedText = normalizeText(input.text ?? "");
  const graphemes = countGraphemes(normalizedText);
  const bytes = utf8ByteLength(normalizedText);

  const hasEmbed = Boolean(
    (input.images?.length ?? 0) > 0 || input.video || input.external || input.quote,
  );

  if (normalizedText.trim().length === 0 && !hasEmbed) {
    issues.push({
      severity: "error",
      code: "bluesky.text.empty",
      field: "text",
      message: "Post text cannot be empty unless an embed (images, video, external card, or quote) is present.",
    });
  }

  if (graphemes > BSKY_MAX_GRAPHEMES) {
    issues.push({
      severity: "error",
      code: "bluesky.text.maxGraphemes",
      field: "text",
      message: `Text length ${graphemes} graphemes exceeds Bluesky limit of ${BSKY_MAX_GRAPHEMES}.`,
    });
  }
  if (bytes > BSKY_MAX_UTF8_BYTES) {
    issues.push({
      severity: "error",
      code: "bluesky.text.maxBytes",
      field: "text",
      message: `Text byte length ${bytes} exceeds Bluesky limit of ${BSKY_MAX_UTF8_BYTES} UTF-8 bytes.`,
    });
  }
  const textChanged = (input.text ?? "") !== normalizedText;
  if (textChanged) {
    issues.push({
      severity: "warning",
      code: "bluesky.text.normalized",
      field: "text",
      message: "Text will be normalized to NFC + LF before facet byte indexing and submission.",
    });
  }

  if (input.langs && input.langs.length > BSKY_MAX_LANGS) {
    issues.push({
      severity: "error",
      code: "bluesky.langs.maxLength",
      field: "langs",
      message: `At most ${BSKY_MAX_LANGS} language tags are allowed.`,
    });
  }

  if (input.tags) {
    if (input.tags.length > BSKY_MAX_TAGS) {
      issues.push({
        severity: "error",
        code: "bluesky.tags.maxLength",
        field: "tags",
        message: `At most ${BSKY_MAX_TAGS} out-of-band tags are allowed.`,
      });
    }
    for (let i = 0; i < input.tags.length; i += 1) {
      const t = input.tags[i];
      if (typeof t !== "string") {
        issues.push({
          severity: "error",
          code: "bluesky.tags.invalidItem",
          field: `tags[${i}]`,
          message: `Tag at index ${i} must be a string.`,
        });
        continue;
      }
      if (countGraphemes(t) > 64 || utf8ByteLength(t) > 640) {
        issues.push({
          severity: "error",
          code: "bluesky.tags.itemTooLong",
          field: `tags[${i}]`,
          message: `Tag "${t}" exceeds 64 graphemes or 640 UTF-8 bytes.`,
        });
      }
    }
  }

  if (input.facets && input.facets.length > 0) {
    if (textChanged) {
      issues.push({
        severity: "error",
        code: "bluesky.facet.textRequiresPreNormalization",
        field: "facets",
        message: "Explicit facets require already-normalized (NFC + LF) text so byte offsets do not shift.",
      });
    }
    issues.push(...validateBlueskyFacets(normalizedText, input.facets));
  }

  const mediaEmbedCount =
    ((input.images?.length ?? 0) > 0 ? 1 : 0) + (input.video ? 1 : 0) + (input.external ? 1 : 0);
  if (mediaEmbedCount > 1) {
    issues.push({
      severity: "error",
      code: "bluesky.embed.mutuallyExclusive",
      field: "embed",
      message: "Only one media embed (images, video, or external card) may be attached per post.",
    });
  }

  if (input.images && input.images.length > 0) {
    if (input.images.length > BSKY_MAX_IMAGES) {
      issues.push({
        severity: "error",
        code: "bluesky.images.maxCount",
        field: "images",
        message: `At most ${BSKY_MAX_IMAGES} images are allowed (got ${input.images.length}).`,
      });
    }
    for (let i = 0; i < input.images.length; i += 1) {
      const img = input.images[i];
      if (!img || typeof img !== "object" || Array.isArray(img) || typeof img.path !== "string") {
        issues.push({
          severity: "error",
          code: "bluesky.images.invalidItem",
          field: `images[${i}]`,
          message: `images[${i}] must be an object with a string path.`,
        });
        continue;
      }
      if (typeof img.alt !== "string") {
        issues.push({
          severity: "error",
          code: "bluesky.images.altRequired",
          field: `images[${i}].alt`,
          message: `images[${i}].alt must be a string (use "" for empty alt text).`,
        });
      } else {
        const altGraphemes = countGraphemes(img.alt);
        if (altGraphemes > 2_000) {
          issues.push({
            severity: "error",
            code: "bluesky.images.altTooLong",
            field: `images[${i}].alt`,
            message: `Image alt text (${altGraphemes} graphemes) exceeds official client cap of 2,000 graphemes.`,
          });
        } else if (altGraphemes > 1_000) {
          issues.push({
            severity: "warning",
            code: "bluesky.images.altLongWarning",
            field: `images[${i}].alt`,
            message: `Image alt text (${altGraphemes} graphemes) exceeds 1,000 graphemes.`,
          });
        }
      }
      const ext = path.extname(img.path).toLowerCase();
      if (!SUPPORTED_IMAGE_EXTS.has(ext)) {
        issues.push({
          severity: "error",
          code: "bluesky.images.unsupportedFormat",
          field: `images[${i}].path`,
          message: `Unsupported Bluesky image format "${ext}" (expected jpg, jpeg, png, webp, or gif).`,
        });
      } else if (checkFiles) {
        // Animated GIFs pass through untouched, so keep strict byte-cap enforcement for `.gif`.
        const willAutoOptimize = input.rawMedia !== true && ext !== ".gif";
        checkFileSize(img.path, BSKY_MAX_IMAGE_BYTES, `images[${i}].path`, "bluesky.images", issues, willAutoOptimize);
      }
    }
  }

  if (input.external) {
    if (typeof input.external.uri !== "string" || !/^https?:\/\//i.test(input.external.uri)) {
      issues.push({
        severity: "error",
        code: "bluesky.external.invalidUri",
        field: "external.uri",
        message: "external.uri must be a valid http(s):// URL.",
      });
    }
    if (typeof input.external.title !== "string" || typeof input.external.description !== "string") {
      issues.push({
        severity: "error",
        code: "bluesky.external.missingFields",
        field: "external",
        message: "external embed requires string title and description fields.",
      });
    }
    if (input.external.thumbPath && checkFiles) {
      const thumbExt = path.extname(input.external.thumbPath).toLowerCase();
      checkFileSize(
        input.external.thumbPath,
        BSKY_MAX_EXTERNAL_THUMB_BYTES,
        "external.thumbPath",
        "bluesky.external.thumb",
        issues,
        input.rawMedia !== true && thumbExt !== ".gif",
      );
    }
  }

  if (input.video) {
    if (input.video.alt && (countGraphemes(input.video.alt) > 1_000 || utf8ByteLength(input.video.alt) > 10_000)) {
      issues.push({
        severity: "error",
        code: "bluesky.video.altTooLong",
        field: "video.alt",
        message: "Video alt text exceeds 1,000 graphemes or 10,000 UTF-8 bytes.",
      });
    }
    if (checkFiles) {
      checkFileSize(input.video.path, BSKY_MAX_VIDEO_BYTES, "video.path", "bluesky.video", issues);
    }
    if (input.video.captions) {
      if (input.video.captions.length > BSKY_MAX_CAPTIONS) {
        issues.push({
          severity: "error",
          code: "bluesky.video.tooManyCaptions",
          field: "video.captions",
          message: `At most ${BSKY_MAX_CAPTIONS} caption tracks are allowed.`,
        });
      }
      if (checkFiles) {
        for (let i = 0; i < input.video.captions.length; i += 1) {
          const cap = input.video.captions[i];
          if (!cap || typeof cap !== "object" || Array.isArray(cap) || typeof cap.path !== "string") {
            issues.push({
              severity: "error",
              code: "bluesky.video.caption.invalidItem",
              field: `video.captions[${i}]`,
              message: `video.captions[${i}] must be an object with a string path.`,
            });
            continue;
          }
          checkFileSize(
            cap.path,
            BSKY_MAX_CAPTION_BYTES,
            `video.captions[${i}].path`,
            "bluesky.video.caption",
            issues,
          );
        }
      }
    }
  }

  return {
    valid: !issues.some((i) => i.severity === "error"),
    normalizedText,
    issues,
    metrics: {
      graphemes,
      maxGraphemes: BSKY_MAX_GRAPHEMES,
      utf8Bytes: bytes,
      maxUtf8Bytes: BSKY_MAX_UTF8_BYTES,
    },
  };
}

function checkFileSize(
  filePath: string,
  maxBytes: number,
  field: string,
  codePrefix: string,
  issues: ValidationIssue[],
  willAutoOptimize = false,
): void {
  try {
    const info = statSync(filePath);
    if (info.size === 0) {
      issues.push({ severity: "error", code: `${codePrefix}.emptyFile`, field, message: `File is empty: ${filePath}` });
    } else if (info.size > maxBytes) {
      if (willAutoOptimize) {
        issues.push({
          severity: "warning",
          code: `${codePrefix}.willOptimize`,
          field,
          message: `Image file (${info.size} bytes) exceeds ${maxBytes} bytes and will be sanitized and resized to fit on upload (pass --raw-media to skip).`,
        });
      } else {
        issues.push({
          severity: "error",
          code: `${codePrefix}.tooLarge`,
          field,
          message: `File (${info.size} bytes) exceeds limit (${maxBytes} bytes): ${filePath}`,
        });
      }
    }
  } catch {
    issues.push({ severity: "error", code: `${codePrefix}.notFound`, field, message: `File not found: ${filePath}` });
  }
}
