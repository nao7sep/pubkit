import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HttpTransport } from "../../../src/core/index.ts";
import {
  BSKY_MAX_IMAGE_BYTES,
  detectBlueskyFacets,
  validateBlueskyPost,
} from "../../../src/platforms/bluesky/index.ts";
import {
  decodeJwtExpMs,
  generateTid,
  isBlueskyHostedPds,
  parseAtUri,
  resolveDidDocument,
} from "../../../src/platforms/bluesky/pds.ts";
import { useTempDirs } from "../../helpers.ts";

const makeTmp = useTempDirs("pubkit-bsky-val-");

describe("Bluesky validation, facets, and PDS discovery", () => {
  it("counts graphemes (<= 300) and UTF-8 bytes (<= 3,000) and normalizes NFC/CRLF", () => {
    // Family emoji is 1 grapheme, multiple UTF-16 code units, 25 UTF-8 bytes
    const family = "👨‍👩‍👧‍👦";
    const ok = validateBlueskyPost({ text: family.repeat(50) });
    expect(ok.valid).toBe(true);
    expect(ok.metrics?.["graphemes"]).toBe(50);

    // 301 ASCII chars exceeds 300 graphemes
    const tooManyGraphemes = validateBlueskyPost({ text: "a".repeat(301) });
    expect(tooManyGraphemes.valid).toBe(false);
    expect(tooManyGraphemes.issues.some((i) => i.code === "bluesky.text.maxGraphemes")).toBe(true);

    // 200 family emojis = 200 graphemes (<=300) but 5,000 UTF-8 bytes (>3,000)
    const tooManyBytes = validateBlueskyPost({ text: family.repeat(200) });
    expect(tooManyBytes.valid).toBe(false);
    expect(tooManyBytes.issues.some((i) => i.code === "bluesky.text.maxBytes")).toBe(true);

    // CRLF + NFD normalization warning
    const nfd = "e\u0301\r\nline2";
    const norm = validateBlueskyPost({ text: nfd });
    expect(norm.valid).toBe(true);
    expect(norm.normalizedText).toBe("é\nline2");
    expect(norm.issues.some((i) => i.code === "bluesky.text.normalized")).toBe(true);
  });

  it("enforces 2 MB image limit vs 1 MB external card thumbnail asymmetry", () => {
    const dir = makeTmp();
    const img15Mb = path.join(dir, "1_5mb.jpg");
    writeFileSync(img15Mb, Buffer.alloc(1_500_000, 1));
    const img21Mb = path.join(dir, "2_1mb.jpg");
    writeFileSync(img21Mb, Buffer.alloc(BSKY_MAX_IMAGE_BYTES + 1, 1));

    expect(
      validateBlueskyPost({
        text: "Photo ok",
        images: [{ path: img15Mb, alt: "1.5 MB image" }],
      }).valid,
    ).toBe(true);

    // Default mode allows oversized source images with a warning (auto-sanitized/resized on upload)
    const autoOptImg = validateBlueskyPost({
      text: "Photo auto-opt",
      images: [{ path: img21Mb, alt: "2.1 MB image" }],
    });
    expect(autoOptImg.valid).toBe(true);
    expect(autoOptImg.issues.some((i) => i.code === "bluesky.images.willOptimize")).toBe(true);

    // Oversized GIF stays a hard error even in default mode (animated GIFs pass through untouched)
    const bigGif = path.join(dir, "2_1mb.gif");
    writeFileSync(bigGif, Buffer.alloc(BSKY_MAX_IMAGE_BYTES + 1, 1));
    const badGif = validateBlueskyPost({
      text: "GIF too big",
      images: [{ path: bigGif, alt: "2.1 MB gif" }],
    });
    expect(badGif.valid).toBe(false);
    expect(badGif.issues.some((i) => i.code === "bluesky.images.tooLarge")).toBe(true);

    // Non-boolean rawMedia is rejected at validation time
    const badRawFlag = validateBlueskyPost({
      text: "Bad flag",
      rawMedia: "false" as unknown as boolean,
    });
    expect(badRawFlag.valid).toBe(false);
    expect(badRawFlag.issues.some((i) => i.code === "bluesky.rawMedia.invalid")).toBe(true);

    // rawMedia: true enforces the strict 2 MB image limit vs 1 MB external card thumbnail asymmetry
    const badImg = validateBlueskyPost({
      text: "Photo too big",
      images: [{ path: img21Mb, alt: "2.1 MB image" }],
      rawMedia: true,
    });
    expect(badImg.valid).toBe(false);
    expect(badImg.issues.some((i) => i.code === "bluesky.images.tooLarge")).toBe(true);

    // 1.5 MB fails as an external link card thumb (> 1 MB asymmetry!) under rawMedia
    const badThumb = validateBlueskyPost({
      text: "Card",
      rawMedia: true,
      external: {
        uri: "https://example.com",
        title: "Example",
        description: "Desc",
        thumbPath: img15Mb,
      },
    });
    expect(badThumb.valid).toBe(false);
    expect(badThumb.issues.some((i) => i.code === "bluesky.external.thumb.tooLarge")).toBe(true);
  });

  it("enforces mutual exclusivity of media embeds", () => {
    const dualEmbed = validateBlueskyPost(
      {
        text: "both",
        images: [{ path: "/tmp/a.jpg", alt: "" }],
        external: { uri: "https://example.com", title: "T", description: "D" },
      },
      { checkFiles: false },
    );
    expect(dualEmbed.valid).toBe(false);
    expect(dualEmbed.issues.some((i) => i.code === "bluesky.embed.mutuallyExclusive")).toBe(true);

    // Removed/unsupported fields in JSON thread files must fail pre-flight rather than being silently dropped.
    const removedGate = validateBlueskyPost({
      text: "Hello",
      threadgate: { allowFollowing: true },
      postgate: { disableEmbedding: true },
    } as never);
    expect(removedGate.valid).toBe(false);
    expect(removedGate.issues.filter((i) => i.code === "bluesky.input.unsupportedField")).toHaveLength(2);

    const nullCaption = validateBlueskyPost(
      {
        text: "Video",
        video: { path: "clip.mp4", captions: [null as never] },
      },
      { checkFiles: false },
    );
    expect(nullCaption.valid).toBe(false);
    expect(nullCaption.issues.some((i) => i.code === "bluesky.video.caption.invalidItem")).toBe(true);
  });

  it("detects UTF-8 byte-offset URL, mention, and hashtag facets accurately with CJK + emoji and rejects #123", async () => {
    const text = "日本語✨ @alice.bsky.social 見て https://example.com/a?x=1 #家庭学習 #123 ＃テスト。";
    const facets = await detectBlueskyFacets(text, async (h) => (h === "alice.bsky.social" ? "did:plc:alice123" : null));

    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const rawBytes = enc.encode(text);
    const slice = (f: (typeof facets)[number]) => dec.decode(rawBytes.slice(f.index.byteStart, f.index.byteEnd));

    expect(facets).toHaveLength(4);
    expect(slice(facets[0]!)).toBe("@alice.bsky.social");
    expect(facets[0]!.features[0]).toEqual({ $type: "app.bsky.richtext.facet#mention", did: "did:plc:alice123" });

    expect(slice(facets[1]!)).toBe("https://example.com/a?x=1");
    expect(facets[1]!.features[0]).toEqual({
      $type: "app.bsky.richtext.facet#link",
      uri: "https://example.com/a?x=1",
    });

    expect(slice(facets[2]!)).toBe("#家庭学習");
    expect(facets[2]!.features[0]).toEqual({ $type: "app.bsky.richtext.facet#tag", tag: "家庭学習" });

    // #123 must be skipped; full-width ＃テスト must trim trailing Japanese period 。
    expect(slice(facets[3]!)).toBe("＃テスト");
    expect(facets[3]!.features[0]).toEqual({ $type: "app.bsky.richtext.facet#tag", tag: "テスト" });
  });

  it("parses AT-URIs, discovers PDS from PLC DID doc, classifies Entryway hosts, generates monotonic TIDs, and decodes JWT exp", async () => {
    expect(parseAtUri("at://did:plc:abc/app.bsky.feed.post/3k2abc")).toEqual({
      repo: "did:plc:abc",
      collection: "app.bsky.feed.post",
      rkey: "3k2abc",
    });
    expect(isBlueskyHostedPds("https://shard01.us-west.host.bsky.network")).toBe(true);
    expect(isBlueskyHostedPds("https://pds.example.org")).toBe(false);

    const t1 = generateTid(1_700_000_000_000, 1);
    const t2 = generateTid(1_700_000_000_000, 1);
    expect(t1).toHaveLength(13);
    expect(t2).toHaveLength(13);
    expect(t2 > t1).toBe(true);

    const payload = Buffer.from(JSON.stringify({ exp: 1_900_000_000 })).toString("base64url");
    expect(decodeJwtExpMs(`hdr.${payload}.sig`)).toBe(1_900_000_000_000);

    const mockHttp = new HttpTransport({
      fetch: async () =>
        new Response(
          JSON.stringify({
            id: "did:plc:test123",
            alsoKnownAs: ["at://current.bsky.social"],
            service: [
              {
                id: "#atproto_pds",
                type: "AtprotoPersonalDataServer",
                serviceEndpoint: "https://shard01.us-west.host.bsky.network/",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    const doc = await resolveDidDocument("did:plc:test123", mockHttp, "https://plc.directory");
    expect(doc.pdsEndpoint).toBe("https://shard01.us-west.host.bsky.network");
    expect(doc.handle).toBe("current.bsky.social");

    for (const badDid of ["did:web:evil.com/path", "did:web:evil.com?x=1", "did:web:evil.com#frag", "did:web:evil.com extra", "did:web:"]) {
      await expect(resolveDidDocument(badDid, mockHttp, "https://plc.directory")).rejects.toMatchObject({
        code: "args.invalid",
      });
    }
  });
});
