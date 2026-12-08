/**
 * Pure offline pre-flight validator for Meta Instagram Graph API posts:
 * caption/hashtag/mention limits, JPEG + sRGB + 0.8–1.91 aspect-ratio checks (with float-rounding guard),
 * carousel 2–10 count + item-0 ratio lock, Reels vs Story/Carousel video bounds, Trial Reels params,
 * and offline `authMode` capability gating (`instagram-login` vs `facebook-login`).
 */

import { statSync } from "node:fs";
import {
  normalizeText,
  type InstagramAuthMode,
  type ValidationIssue,
  type ValidationResult,
} from "../../core/index.ts";
import type {
  InstagramMediaDimensions,
  InstagramPostInput,
  InstagramValidateOptions,
} from "./types.ts";

export const IG_MAX_CAPTION_CHARS = 2_200;
export const IG_HARD_MAX_HASHTAGS = 30;
export const IG_SOFT_MAX_HASHTAGS = 5;
export const IG_MAX_MENTIONS = 20;
export const IG_MAX_ALT_TEXT = 1_000;
export const IG_MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MiB
export const IG_MIN_ASPECT_RATIO = 0.8; // 4:5
export const IG_MAX_ASPECT_RATIO = 1.91; // 1.91:1
export const IG_SAFE_MIN_ASPECT_RATIO = 0.801;
export const IG_SAFE_MAX_ASPECT_RATIO = 1.909;
export const IG_MIN_CAROUSEL_ITEMS = 2;
export const IG_MAX_CAROUSEL_ITEMS = 10;
export const IG_MAX_REEL_BYTES = 300 * 1024 * 1024; // 300 MB
export const IG_MAX_REEL_DURATION_SEC = 900; // 15 min
export const IG_MAX_STORY_CAROUSEL_VIDEO_BYTES = 100 * 1024 * 1024; // 100 MB
export const IG_MAX_STORY_CAROUSEL_VIDEO_DURATION_SEC = 60;
export const IG_MIN_VIDEO_DURATION_SEC = 3;

const VALID_KINDS = new Set(["photo", "carousel", "reel", "trial-reel", "story"]);
const HASHTAG_RE = /#([^\s\u3000#]+)/gu;
const MENTION_RE = /(?<![A-Za-z0-9._])@([a-zA-Z0-9._]{1,30})/gu;

function isValidHttpsUrl(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

function isLikelyNonJpegUrl(url: string): boolean {
  try {
    const ext = new URL(url).pathname.toLowerCase();
    return /\.(png|webp|gif|heic|bmp|tiff|avif)$/.test(ext);
  } catch {
    return false;
  }
}

function validateImageMetrics(
  dim: InstagramMediaDimensions | undefined,
  fieldPrefix: string,
  issues: ValidationIssue[],
  checkAspectRatio = true,
): number | null {
  if (!dim) return null;
  if (dim.bytes !== undefined && dim.bytes > IG_MAX_IMAGE_BYTES) {
    issues.push({
      severity: "error",
      code: "instagram.image.tooLarge",
      field: `${fieldPrefix}.bytes`,
      message: `Image (${dim.bytes} bytes) exceeds Instagram 8 MB limit.`,
    });
  }
  if (dim.colorSpace && !dim.colorSpace.toLowerCase().includes("srgb")) {
    issues.push({
      severity: "error",
      code: "instagram.image.colorSpace",
      field: `${fieldPrefix}.colorSpace`,
      message: `Instagram requires sRGB JPEG images (got "${dim.colorSpace}").`,
    });
  }
  if (checkAspectRatio && dim.width > 0 && dim.height > 0) {
    const ratio = dim.width / dim.height;
    if (ratio < IG_MIN_ASPECT_RATIO || ratio > IG_MAX_ASPECT_RATIO) {
      issues.push({
        severity: "error",
        code: "instagram.image.aspectRatio",
        field: `${fieldPrefix}.aspectRatio`,
        message: `Image aspect ratio ${ratio.toFixed(4)} is outside Instagram's [0.8, 1.91] range.`,
      });
    } else if (ratio < IG_SAFE_MIN_ASPECT_RATIO || ratio > IG_SAFE_MAX_ASPECT_RATIO) {
      issues.push({
        severity: "warning",
        code: "instagram.image.aspectRatioBoundary",
        field: `${fieldPrefix}.aspectRatio`,
        message: `Image aspect ratio ${ratio.toFixed(4)} is near Meta's rounding boundary (keep inside [0.801, 1.909] to avoid rejection).`,
      });
    }
    return ratio;
  }
  return null;
}

function validateVideoConstraints(
  opts: {
    videoUrl?: string;
    videoPath?: string;
    dim?: InstagramMediaDimensions;
    isReel: boolean;
    authMode?: InstagramAuthMode;
    checkFiles: boolean;
    fieldPrefix: string;
  },
  issues: ValidationIssue[],
): void {
  const maxBytes = opts.isReel ? IG_MAX_REEL_BYTES : IG_MAX_STORY_CAROUSEL_VIDEO_BYTES;
  const maxDur = opts.isReel ? IG_MAX_REEL_DURATION_SEC : IG_MAX_STORY_CAROUSEL_VIDEO_DURATION_SEC;

  if (!opts.videoUrl && !opts.videoPath) {
    issues.push({
      severity: "error",
      code: "instagram.video.missingSource",
      field: opts.fieldPrefix,
      message: "Video post requires either a public https:// videoUrl or a local videoPath (facebook-login only).",
    });
    return;
  }
  if (opts.videoUrl && opts.videoPath) {
    issues.push({
      severity: "error",
      code: "instagram.video.conflictingSources",
      field: opts.fieldPrefix,
      message: "Specify either videoUrl or videoPath, not both.",
    });
  }
  if (opts.videoUrl && !isValidHttpsUrl(opts.videoUrl)) {
    issues.push({
      severity: "error",
      code: "instagram.video.invalidUrl",
      field: `${opts.fieldPrefix}.videoUrl`,
      message: "videoUrl must be a publicly reachable https:// URL.",
    });
  }
  if (opts.videoPath) {
    if (opts.authMode === "instagram-login") {
      issues.push({
        severity: "error",
        code: "instagram.authMode.resumableRequiresFacebookLogin",
        field: `${opts.fieldPrefix}.videoPath`,
        message:
          'Direct binary video upload (`videoPath` via rupload.facebook.com) requires authMode "facebook-login"; use a public https:// videoUrl under "instagram-login".',
      });
    }
    if (opts.checkFiles) {
      try {
        const info = statSync(opts.videoPath);
        if (info.size === 0) {
          issues.push({
            severity: "error",
            code: "instagram.video.emptyFile",
            field: `${opts.fieldPrefix}.videoPath`,
            message: `Video file is empty: ${opts.videoPath}`,
          });
        } else if (info.size > maxBytes) {
          issues.push({
            severity: "error",
            code: "instagram.video.tooLarge",
            field: `${opts.fieldPrefix}.videoPath`,
            message: `Video file (${info.size} bytes) exceeds ${opts.isReel ? "300 MB Reels" : "100 MB Story/Carousel"} limit.`,
          });
        }
      } catch {
        issues.push({
          severity: "error",
          code: "instagram.video.notFound",
          field: `${opts.fieldPrefix}.videoPath`,
          message: `Video file not found: ${opts.videoPath}`,
        });
      }
    }
  }
  if (opts.dim?.bytes !== undefined && opts.dim.bytes > maxBytes) {
    issues.push({
      severity: "error",
      code: "instagram.video.tooLarge",
      field: `${opts.fieldPrefix}.bytes`,
      message: `Video (${opts.dim.bytes} bytes) exceeds ${opts.isReel ? "300 MB Reels" : "100 MB Story/Carousel"} limit.`,
    });
  }
  if (opts.dim?.durationSec !== undefined) {
    if (opts.dim.durationSec < IG_MIN_VIDEO_DURATION_SEC || opts.dim.durationSec > maxDur) {
      issues.push({
        severity: "error",
        code: "instagram.video.duration",
        field: `${opts.fieldPrefix}.durationSec`,
        message: `Video duration ${opts.dim.durationSec}s is outside [${IG_MIN_VIDEO_DURATION_SEC}s, ${maxDur}s].`,
      });
    }
  }
}

export function validateInstagramPost(
  input: InstagramPostInput,
  options: InstagramValidateOptions = {},
): ValidationResult {
  const issues: ValidationIssue[] = [];
  const checkFiles = options.checkFiles ?? true;
  const hashtagPolicy = options.hashtagPolicy ?? "warn-5";

  const normalizedCaption = normalizeText(input.caption ?? "");
  const captionLen = Array.from(normalizedCaption).length;
  const hashtags = [...normalizedCaption.matchAll(HASHTAG_RE)].map((m) => m[1]!);
  const mentions = [...normalizedCaption.matchAll(MENTION_RE)].map((m) => m[1]!);

  if (!VALID_KINDS.has(input.kind)) {
    issues.push({
      severity: "error",
      code: "instagram.kind.invalid",
      field: "kind",
      message: `Invalid Instagram post kind "${String(input.kind)}" (expected photo, carousel, reel, trial-reel, or story).`,
    });
  }

  if (normalizedCaption !== (input.caption ?? "")) {
    issues.push({
      severity: "warning",
      code: "instagram.caption.normalized",
      field: "caption",
      message: "Caption will be normalized to NFC + LF before submission.",
    });
  }

  if (captionLen > IG_MAX_CAPTION_CHARS) {
    issues.push({
      severity: "error",
      code: "instagram.caption.maxLength",
      field: "caption",
      message: `Caption length ${captionLen} exceeds Instagram's ${IG_MAX_CAPTION_CHARS}-character limit.`,
    });
  }

  if (hashtags.length > IG_HARD_MAX_HASHTAGS) {
    issues.push({
      severity: "error",
      code: "instagram.hashtags.maxHard",
      field: "caption",
      message: `Caption contains ${hashtags.length} hashtags (hard limit is ${IG_HARD_MAX_HASHTAGS}).`,
    });
  } else if (hashtags.length > IG_SOFT_MAX_HASHTAGS && hashtagPolicy !== "legacy-30") {
    issues.push({
      severity: hashtagPolicy === "strict-5" ? "error" : "warning",
      code: "instagram.hashtags.maxFiveRollout",
      field: "caption",
      message: `Caption contains ${hashtags.length} hashtags; Instagram enforces a 5-hashtag cap on many accounts.`,
    });
  }

  if (mentions.length > IG_MAX_MENTIONS) {
    issues.push({
      severity: "error",
      code: "instagram.mentions.maxCount",
      field: "caption",
      message: `Caption contains ${mentions.length} @mentions (limit is ${IG_MAX_MENTIONS}).`,
    });
  }

  if (input.firstComment !== undefined) {
    if (input.kind === "story") {
      issues.push({
        severity: "error",
        code: "instagram.firstComment.notSupportedOnStory",
        field: "firstComment",
        message: "firstComment is not supported on Stories.",
      });
    } else if (input.firstComment.trim().length === 0) {
      issues.push({
        severity: "error",
        code: "instagram.firstComment.empty",
        field: "firstComment",
        message: "firstComment cannot be empty when specified.",
      });
    }
  }

  if (input.trialGraduationStrategy !== undefined && input.kind !== "trial-reel") {
    issues.push({
      severity: "error",
      code: "instagram.trialReel.kindMismatch",
      field: "trialGraduationStrategy",
      message: 'trialGraduationStrategy is only valid with kind "trial-reel".',
    });
  }

  if (input.altText !== undefined) {
    if (input.kind !== "photo") {
      issues.push({
        severity: "error",
        code: "instagram.altText.imageOnly",
        field: "altText",
        message: "Top-level altText is only supported on image posts (for carousels, set altText on IMAGE items).",
      });
    } else if (Array.from(input.altText).length > IG_MAX_ALT_TEXT) {
      issues.push({
        severity: "error",
        code: "instagram.altText.maxLength",
        field: "altText",
        message: `altText exceeds ${IG_MAX_ALT_TEXT} characters.`,
      });
    }
  }

  if (input.kind === "photo") {
    if (input.videoUrl || input.videoPath || (input.carouselItems?.length ?? 0) > 0) {
      issues.push({
        severity: "error",
        code: "instagram.media.conflictingInputs",
        field: "kind",
        message: 'Photo post cannot specify videoUrl, videoPath, or carouselItems.',
      });
    }
    if (!input.imageUrl || !isValidHttpsUrl(input.imageUrl)) {
      issues.push({
        severity: "error",
        code: "instagram.photo.invalidUrl",
        field: "imageUrl",
        message: "Photo post requires a publicly reachable https:// JPEG imageUrl.",
      });
    } else if (isLikelyNonJpegUrl(input.imageUrl)) {
      issues.push({
        severity: "error",
        code: "instagram.image.jpegOnly",
        field: "imageUrl",
        message: "Instagram Feed photo API accepts JPEG images only (detected non-JPEG extension).",
      });
    }
    validateImageMetrics(input.dimensions, "dimensions", issues);
  } else if (input.kind === "reel" || input.kind === "trial-reel") {
    if (input.imageUrl || (input.carouselItems?.length ?? 0) > 0) {
      issues.push({
        severity: "error",
        code: "instagram.media.conflictingInputs",
        field: "kind",
        message: `${input.kind} post cannot specify imageUrl or carouselItems (use coverUrl for a Reel cover).`,
      });
    }
    validateVideoConstraints(
      {
        videoUrl: input.videoUrl,
        videoPath: input.videoPath,
        dim: input.dimensions,
        isReel: true,
        authMode: options.authMode,
        checkFiles,
        fieldPrefix: "video",
      },
      issues,
    );
    if (input.kind === "trial-reel") {
      if (
        input.trialGraduationStrategy !== "MANUAL" &&
        input.trialGraduationStrategy !== "SS_PERFORMANCE"
      ) {
        issues.push({
          severity: "error",
          code: "instagram.trialReel.strategyRequired",
          field: "trialGraduationStrategy",
          message: 'Trial Reel requires trialGraduationStrategy to be "MANUAL" or "SS_PERFORMANCE".',
        });
      }
    }
  } else if (input.kind === "story") {
    if (normalizedCaption.trim().length > 0) {
      issues.push({
        severity: "warning",
        code: "instagram.story.captionIgnored",
        field: "caption",
        message: "Instagram Stories API ignores captions.",
      });
    }
    const hasImage = Boolean(input.imageUrl);
    const hasVideo = Boolean(input.videoUrl || input.videoPath);
    if (hasImage === hasVideo) {
      issues.push({
        severity: "error",
        code: "instagram.story.exactlyOneMedia",
        field: "story",
        message: "Story requires either an imageUrl or a videoUrl/videoPath (not both).",
      });
    } else if (hasImage) {
      if (!isValidHttpsUrl(input.imageUrl!)) {
        issues.push({
          severity: "error",
          code: "instagram.story.invalidImageUrl",
          field: "imageUrl",
          message: "Story imageUrl must be a valid https:// URL.",
        });
      } else if (isLikelyNonJpegUrl(input.imageUrl!)) {
        issues.push({
          severity: "error",
          code: "instagram.image.jpegOnly",
          field: "imageUrl",
          message: "Instagram Story image API accepts JPEG images only.",
        });
      }
      validateImageMetrics(input.dimensions, "dimensions", issues, false);
    } else {
      validateVideoConstraints(
        {
          videoUrl: input.videoUrl,
          videoPath: input.videoPath,
          dim: input.dimensions,
          isReel: false,
          authMode: options.authMode,
          checkFiles,
          fieldPrefix: "video",
        },
        issues,
      );
    }
  } else if (input.kind === "carousel") {
    if (input.userTags && input.userTags.length > 0) {
      issues.push({
        severity: "error",
        code: "instagram.carousel.userTagsUnsupported",
        field: "userTags",
        message: "Top-level userTags are not supported on carousel parent containers.",
      });
    }
    const items = input.carouselItems ?? [];
    if (items.length < IG_MIN_CAROUSEL_ITEMS || items.length > IG_MAX_CAROUSEL_ITEMS) {
      issues.push({
        severity: "error",
        code: "instagram.carousel.count",
        field: "carouselItems",
        message: `Instagram carousel requires ${IG_MIN_CAROUSEL_ITEMS}–${IG_MAX_CAROUSEL_ITEMS} items (got ${items.length}).`,
      });
    }
    let firstRatio: number | null = null;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      if (item.mediaType === "IMAGE") {
        if (!item.imageUrl || !isValidHttpsUrl(item.imageUrl)) {
          issues.push({
            severity: "error",
            code: "instagram.carousel.invalidImageUrl",
            field: `carouselItems[${i}].imageUrl`,
            message: `Carousel item ${i} requires a valid https:// JPEG imageUrl.`,
          });
        } else if (isLikelyNonJpegUrl(item.imageUrl)) {
          issues.push({
            severity: "error",
            code: "instagram.image.jpegOnly",
            field: `carouselItems[${i}].imageUrl`,
            message: `Carousel item ${i} must be JPEG (detected non-JPEG extension).`,
          });
        }
        if (item.altText && Array.from(item.altText).length > IG_MAX_ALT_TEXT) {
          issues.push({
            severity: "error",
            code: "instagram.altText.maxLength",
            field: `carouselItems[${i}].altText`,
            message: `Carousel item ${i} altText exceeds ${IG_MAX_ALT_TEXT} characters.`,
          });
        }
        const ratio = validateImageMetrics(item.dimensions, `carouselItems[${i}]`, issues);
        if (i === 0) firstRatio = ratio;
        else if (firstRatio !== null && ratio !== null && Math.abs(ratio - firstRatio) > 0.05) {
          issues.push({
            severity: "warning",
            code: "instagram.carousel.aspectRatioMismatch",
            field: `carouselItems[${i}].dimensions`,
            message: `Carousel item ${i} aspect ratio (${ratio.toFixed(3)}) differs from item 0 (${firstRatio.toFixed(3)}); Instagram crops subsequent slides to item 0's ratio.`,
          });
        }
      } else {
        if (item.altText !== undefined) {
          issues.push({
            severity: "error",
            code: "instagram.altText.imageOnly",
            field: `carouselItems[${i}].altText`,
            message: `Carousel item ${i} is VIDEO; Instagram alt_text is only supported on IMAGE items.`,
          });
        }
        validateVideoConstraints(
          {
            videoUrl: item.videoUrl,
            videoPath: item.videoPath,
            dim: item.dimensions,
            isReel: false,
            authMode: options.authMode,
            checkFiles,
            fieldPrefix: `carouselItems[${i}]`,
          },
          issues,
        );
      }
    }
  }

  return {
    valid: !issues.some((i) => i.severity === "error"),
    normalizedText: normalizedCaption,
    issues,
    metrics: {
      captionChars: captionLen,
      maxCaptionChars: IG_MAX_CAPTION_CHARS,
      hashtags: hashtags.length,
      mentions: mentions.length,
      kind: input.kind,
    },
  };
}
