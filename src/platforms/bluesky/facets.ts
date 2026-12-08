/**
 * AT Protocol rich-text facet detection and validation using exact UTF-8 byte offsets.
 */

import { countGraphemes, utf8ByteLength, type ValidationIssue } from "../../core/index.ts";
import type { BlueskyFacet } from "./types.ts";

const UTF8 = new TextEncoder();

// Match http(s):// URLs even immediately after CJK characters or CJK quotes (`詳細はhttps://…`, `「https://…」`),
// stopping cleanly before CJK, Hangul, astral emoji, whitespace, and closing delimiters.
const URL_RE =
  /(https?:\/\/[^\s\u1100-\u11FF\u3000-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF\u{1F000}-\u{1FAFF}<>[\]"'`]+)/giu;
const MENTION_RE =
  /(^|[^\w.-])@([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+)/gu;
const HASHTAG_RE = /(^|[\s\u3000「『（(【\[])([#＃]([^\s\u3000#＃]+))/gu;

const TRAILING_URL_PUNCT_RE = /[.,;:!?'"\]}。、！？）」』】…：]+$/;
const TRAILING_TAG_PUNCT_RE = /[.,;:!?)'"\]}。、！？）」』】…：]+$/;
const DIGITS_OR_PUNCT_ONLY_RE = /^[\d\p{P}\p{S}\uFE0F\u20E3]+$/u;

function utf8OffsetAt(text: string, charIndex: number): number {
  return UTF8.encode(text.slice(0, charIndex)).byteLength;
}

function trimBalancedUrl(raw: string): string {
  let s = raw.replace(TRAILING_URL_PUNCT_RE, "");
  while (s.endsWith(")")) {
    const opens = (s.match(/\(/g) ?? []).length;
    const closes = (s.match(/\)/g) ?? []).length;
    if (closes > opens) {
      s = s.slice(0, -1).replace(TRAILING_URL_PUNCT_RE, "");
    } else {
      break;
    }
  }
  return s;
}

/**
 * Detects URL, mention, and hashtag facets on already-normalized (NFC, LF) text.
 * Mentions are resolved via `resolveHandle`; `null` omits the mention, whereas transport/rate-limit
 * errors propagate cleanly so transient outages never silently publish broken mentions.
 */
export async function detectBlueskyFacets(
  normalizedText: string,
  resolveHandle?: (handle: string) => Promise<string | null>,
): Promise<BlueskyFacet[]> {
  const facets: BlueskyFacet[] = [];
  const occupied: Array<{ start: number; end: number }> = [];

  const overlaps = (start: number, end: number): boolean =>
    occupied.some((r) => start < r.end && end > r.start);

  const pushFacet = (byteStart: number, byteEnd: number, facet: BlueskyFacet): void => {
    if (byteEnd <= byteStart || overlaps(byteStart, byteEnd)) return;
    occupied.push({ start: byteStart, end: byteEnd });
    facets.push(facet);
  };

  // 1. URLs
  URL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = URL_RE.exec(normalizedText)) !== null) {
    // Skip URLs glued inside ASCII words (e.g., foohttps://bar)
    if (m.index > 0 && /[A-Za-z0-9]/.test(normalizedText[m.index - 1]!)) {
      continue;
    }
    const cleanUrl = trimBalancedUrl(m[1]!);
    if (!cleanUrl) continue;
    const byteStart = utf8OffsetAt(normalizedText, m.index);
    const byteEnd = byteStart + UTF8.encode(cleanUrl).byteLength;
    pushFacet(byteStart, byteEnd, {
      index: { byteStart, byteEnd },
      features: [{ $type: "app.bsky.richtext.facet#link", uri: cleanUrl }],
    });
  }

  // 2. Mentions
  if (resolveHandle) {
    MENTION_RE.lastIndex = 0;
    const mentionMatches: Array<{ startIdx: number; len: number; handle: string }> = [];
    while ((m = MENTION_RE.exec(normalizedText)) !== null) {
      const prefixLen = m[1]!.length;
      const handle = m[2]!;
      mentionMatches.push({ startIdx: m.index + prefixLen, len: handle.length + 1, handle });
    }
    for (const item of mentionMatches) {
      const did = await resolveHandle(item.handle);
      if (!did) continue;
      const byteStart = utf8OffsetAt(normalizedText, item.startIdx);
      const byteEnd = byteStart + UTF8.encode(normalizedText.slice(item.startIdx, item.startIdx + item.len)).byteLength;
      pushFacet(byteStart, byteEnd, {
        index: { byteStart, byteEnd },
        features: [{ $type: "app.bsky.richtext.facet#mention", did }],
      });
    }
  }

  // 3. Hashtags (reject digits/punctuation-only & keycap #️⃣; enforce <=64 graphemes & <=640 bytes)
  HASHTAG_RE.lastIndex = 0;
  while ((m = HASHTAG_RE.exec(normalizedText)) !== null) {
    const prefixLen = m[1]!.length;
    const rawToken = m[2]!;
    const cleanToken = rawToken.replace(TRAILING_TAG_PUNCT_RE, "");
    const tag = cleanToken.replace(/^[#＃]/, "");
    if (!tag || DIGITS_OR_PUNCT_ONLY_RE.test(tag)) continue;
    if (countGraphemes(tag) > 64 || utf8ByteLength(tag) > 640) continue;
    const startIdx = m.index + prefixLen;
    const byteStart = utf8OffsetAt(normalizedText, startIdx);
    const byteEnd = byteStart + UTF8.encode(cleanToken).byteLength;
    pushFacet(byteStart, byteEnd, {
      index: { byteStart, byteEnd },
      features: [{ $type: "app.bsky.richtext.facet#tag", tag }],
    });
  }

  facets.sort((a, b) => a.index.byteStart - b.index.byteStart);
  return facets;
}

export function validateBlueskyFacets(normalizedText: string, facets: readonly BlueskyFacet[]): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const totalBytes = utf8ByteLength(normalizedText);
  const sorted = [...facets].sort((a, b) => a.index.byteStart - b.index.byteStart);

  for (let i = 0; i < sorted.length; i += 1) {
    const f = sorted[i]!;
    const { byteStart, byteEnd } = f.index;
    if (
      !Number.isInteger(byteStart) ||
      !Number.isInteger(byteEnd) ||
      byteStart < 0 ||
      byteEnd <= byteStart ||
      byteEnd > totalBytes
    ) {
      issues.push({
        severity: "error",
        code: "bluesky.facet.invalidRange",
        field: `facets[${i}]`,
        message: `Facet byte range [${byteStart}, ${byteEnd}) is out of bounds for text of ${totalBytes} UTF-8 bytes.`,
      });
    }
    if (i > 0 && byteStart < sorted[i - 1]!.index.byteEnd) {
      issues.push({
        severity: "error",
        code: "bluesky.facet.overlapping",
        field: `facets[${i}]`,
        message: `Facet byte range [${byteStart}, ${byteEnd}) overlaps previous facet.`,
      });
    }
    for (const feat of f.features) {
      if (feat.$type === "app.bsky.richtext.facet#tag") {
        if (countGraphemes(feat.tag) > 64 || utf8ByteLength(feat.tag) > 640) {
          issues.push({
            severity: "error",
            code: "bluesky.facet.tagTooLong",
            field: `facets[${i}]`,
            message: `Hashtag "${feat.tag}" exceeds 64 graphemes or 640 UTF-8 bytes.`,
          });
        }
      }
    }
  }
  return issues;
}
