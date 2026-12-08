import { describe, expect, it } from "vitest";
import {
  codePointLength,
  countGraphemes,
  normalizeText,
  sliceCodePoints,
  stripVolatileUrlQuery,
  unescapeBasicHtmlEntities,
  utf8ByteLength,
} from "../../src/core/index.ts";

describe("core text utilities", () => {
  it("normalizes CRLF, bare CR, NFD, and optional trailing whitespace", () => {
    const raw = "か\u3099\r\nは\u309a\rテスト  \n ";
    expect(normalizeText(raw)).toBe("が\nぱ\nテスト  \n ");
    expect(normalizeText(raw, { trimTrailingWhitespace: true })).toBe("が\nぱ\nテスト");
  });

  it("counts graphemes, UTF-8 bytes, and slices Unicode code points accurately with ZWJ emojis", () => {
    const sample = "A &amp; B / 🧪🚀👨‍💻 https://t.co/lWKchrZuhG";
    expect(countGraphemes("👨‍💻")).toBe(1);
    expect(utf8ByteLength("🧪")).toBe(4);
    expect(codePointLength("🧪🚀")).toBe(2);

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
