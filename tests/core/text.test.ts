import { describe, expect, it } from "vitest";
import {
  countGraphemes,
  normalizeText,
  sliceCodePoints,
  stripVolatileUrlQuery,
  unescapeBasicHtmlEntities,
  utf8ByteLength,
} from "../../src/core/text.ts";

describe("core text utilities", () => {
  it("normalizes CRLF, bare CR, NFD, and full Unicode White_Space trailing trim excluding U+FEFF", () => {
    const raw = "か\u3099\r\nは\u309a\rテスト  \n \u00A0\u2003\u202F\u3000";
    expect(normalizeText(raw)).toBe("が\nぱ\nテスト  \n \u00A0\u2003\u202F\u3000");
    expect(normalizeText(raw, { trimTrailingWhitespace: true })).toBe("が\nぱ\nテスト");
    expect(normalizeText("hello\uFEFF", { trimTrailingWhitespace: true })).toBe("hello\uFEFF");
    expect(normalizeText("hello\u200B ", { trimTrailingWhitespace: true })).toBe("hello\u200B");
  });

  it("counts graphemes, UTF-8 bytes, and slices Unicode code points accurately with ZWJ emojis", () => {
    const sample = "A &amp; B / 🧪🚀👨‍💻 https://t.co/lWKchrZuhG";
    expect(countGraphemes("👨‍💻")).toBe(1);
    expect(utf8ByteLength("🧪")).toBe(4);

    const start = Array.from("A &amp; B / 🧪🚀👨‍💻 ").length;
    const end = start + "https://t.co/lWKchrZuhG".length;
    expect(sliceCodePoints(sample, start, end)).toBe("https://t.co/lWKchrZuhG");
  });

  it("unescapes basic HTML entities in a single pass without double-decoding", () => {
    expect(unescapeBasicHtmlEntities("A &amp; B &lt; C &gt; D &amp;lt;")).toBe("A & B < C > D &lt;");
  });

  it("strips volatile signed CDN query parameters while keeping non-volatile params", () => {
    const cleaned = stripVolatileUrlQuery(
      "https://scontent.cdninstagram.com/v/photo.jpg?oe=67ABCDEF&oh=00_deadbeef&width=1080",
    );
    expect(cleaned).toBe("https://scontent.cdninstagram.com/v/photo.jpg?width=1080");
  });
});
