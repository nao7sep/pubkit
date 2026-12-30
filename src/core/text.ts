/**
 * Shared Unicode, grapheme, UTF-8 byte, HTML-entity, and timestamp utilities.
 */

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const UTF8_ENCODER = new TextEncoder();
const DEFAULT_TRAILING_URL_PUNCT_RE = /[.,;:!?'"\]}。、！？）」』】…：]+$/;

export interface NormalizeTextOptions {
  trimTrailingWhitespace?: boolean;
}

/**
 * Normalizes line endings (\r\n and bare \r -> \n) and Unicode NFC before length
 * checks, facet byte indexing, or submission.
 */
export function normalizeText(text: string, options: NormalizeTextOptions = {}): string {
  let out = text.replace(/\r\n?/g, "\n").normalize("NFC");
  if (options.trimTrailingWhitespace) {
    // Unicode White_Space naturally excludes U+FEFF (BOM) and zero-width format characters.
    out = out.replace(/\p{White_Space}+$/u, "");
  }
  return out;
}

export function segmentGraphemes(text: string): Iterable<Intl.SegmentData> {
  return GRAPHEME_SEGMENTER.segment(text);
}

export function countGraphemes(text: string): number {
  let count = 0;
  for (const _seg of segmentGraphemes(text)) {
    count += 1;
  }
  return count;
}

/**
 * Trims trailing sentence punctuation from a matched URL while keeping balanced
 * inner parentheses such as Wikipedia links (`.../Foo_(bar)`).
 */
export function trimUrlTrailingPunct(
  raw: string,
  trailingPunctRe: RegExp = DEFAULT_TRAILING_URL_PUNCT_RE,
): string {
  let s = raw.replace(trailingPunctRe, "");
  while (s.endsWith(")")) {
    const opens = (s.match(/\(/g) ?? []).length;
    const closes = (s.match(/\)/g) ?? []).length;
    if (closes > opens) {
      s = s.slice(0, -1).replace(trailingPunctRe, "");
    } else {
      break;
    }
  }
  return s;
}

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

export function sliceCodePoints(text: string, start: number, end?: number): string {
  return Array.from(text).slice(start, end).join("");
}

/**
 * Single-pass unescape for standard HTML entities returned by social APIs (such as X API v2)
 * without double-decoding strings like "&amp;lt;".
 */
export function unescapeBasicHtmlEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|#39|#x27);/g, (match, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "#39":
      case "#x27":
        return "'";
      default:
        return match;
    }
  });
}

// ISO date-time without an explicit timezone offset (e.g. "2026-12-08T12:00:00" or "2026-12-08 12:00:00")
const NAIVE_ISO_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

export function normalizeUtcTimestamp(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const d = new Date(value);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const candidate = NAIVE_ISO_RE.test(trimmed) ? `${trimmed.replace(" ", "T")}Z` : trimmed;
    const ms = Date.parse(candidate);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  return null;
}

const DEFAULT_VOLATILE_CDN_PARAMS = new Set([
  "oe",
  "oh",
  "ccb",
  "_nc_sid",
  "_nc_ohc",
  "_nc_ht",
  "_nc_cat",
  "_nc_oc",
  "_nc_gid",
  "edm",
  "efg",
  "x-amz-signature",
  "x-amz-credential",
  "x-amz-date",
  "x-amz-expires",
  "x-amz-security-token",
  "signature",
  "expires",
]);

/**
 * Strips rotating/signed CDN query parameters (case-insensitively) so canonical metadata stays Git-stable.
 */
export function stripVolatileUrlQuery(
  rawUrl: string,
  volatileParams: ReadonlySet<string> = DEFAULT_VOLATILE_CDN_PARAMS,
): string {
  try {
    const parsed = new URL(rawUrl);
    for (const key of [...parsed.searchParams.keys()]) {
      const lower = key.toLowerCase();
      if (volatileParams.has(lower) || volatileParams.has(key) || lower.startsWith("_nc_")) {
        parsed.searchParams.delete(key);
      }
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}
