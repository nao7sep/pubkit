import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CLI_EXIT_CODES, type XCredentials } from "../../../src/core/index.ts";
import { XAuthProvider, buildOAuth1Header } from "../../../src/platforms/x/auth.ts";
import {
  X_PPU_POST_NO_URL_USD,
  X_PPU_POST_WITH_URL_USD,
  computeXWeightedLength,
  validateXPost,
  validateXSearchQuery,
} from "../../../src/platforms/x/index.ts";
import { execCli, useTempDirs } from "../../helpers.ts";

const makeTmp = useTempDirs("pubkit-x-val-");

describe("X weighted length and pre-flight validation", () => {
  it("computes twitter-text v3 weights for ASCII, CJK, ZWJ emoji, and t.co URLs", () => {
    expect(computeXWeightedLength("hello").weightedLength).toBe(5);
    // 140 pure CJK chars = 280 weighted
    expect(computeXWeightedLength("あ".repeat(140)).weightedLength).toBe(280);
    // Single ZWJ emoji counts as 2 weighted chars total (not per code point)
    expect(computeXWeightedLength("👨‍💻").weightedLength).toBe(2);
    // Long URL counts as flat 23 weighted chars without bleeding into trailing Japanese
    const withUrl = computeXWeightedLength("記事: https://example.com/very/long/path/that/exceeds/fifty/chars です");
    // "記事: "(2+2+1+1=6) + 23 + " です"(1+2+2=5) = 34
    expect(withUrl.urls).toEqual(["https://example.com/very/long/path/that/exceeds/fifty/chars"]);
    expect(withUrl.weightedLength).toBe(34);
  });

  it("normalizes NFD, bare CR, CRLF, and trailing whitespace and warns about $0.200 URL surcharge", () => {
    const res = validateXPost(
      { text: "か\u3099\r\nテスト\rhttps://example.com   \n" },
      { checkFiles: false },
    );
    expect(res.valid).toBe(true);
    expect(res.normalizedText).toBe("が\nテスト\nhttps://example.com");
    expect(res.estimatedCostUsd).toBe(X_PPU_POST_WITH_URL_USD);
    expect(res.issues.some((i) => i.code === "x.billing.urlSurcharge")).toBe(true);
    expect(res.issues.some((i) => i.code === "x.text.normalized")).toBe(true);

    const noUrl = validateXPost({ text: "普通の投稿" }, { checkFiles: false });
    expect(noUrl.valid).toBe(true);
    expect(noUrl.estimatedCostUsd).toBe(X_PPU_POST_NO_URL_USD);
  });

  it("rejects >280 standard weighted chars, mixed media, >4 images, and poll+media combinations", async () => {
    const dir = makeTmp();
    const imgPath = path.join(dir, "a.png");
    const vidPath = path.join(dir, "b.mp4");
    await writeFile(imgPath, Buffer.from("fake-png"));
    await writeFile(vidPath, Buffer.from("fake-mp4"));

    const tooLong = validateXPost({ text: "あ".repeat(141) }, { checkFiles: false });
    expect(tooLong.valid).toBe(false);
    expect(tooLong.issues.some((i) => i.code === "x.text.tooLong")).toBe(true);

    const longFormOk = validateXPost({ text: "あ".repeat(200), longForm: true }, { checkFiles: false });
    expect(longFormOk.valid).toBe(true);

    const mixed = validateXPost({ text: "mix", media: [{ path: imgPath }, { path: vidPath }] });
    expect(mixed.valid).toBe(false);
    expect(mixed.issues.some((i) => i.code === "x.media.mixedTypesNotAllowed")).toBe(true);

    const fiveImages = validateXPost({
      text: "five",
      media: [{ path: imgPath }, { path: imgPath }, { path: imgPath }, { path: imgPath }, { path: imgPath }],
    });
    expect(fiveImages.valid).toBe(false);
    expect(fiveImages.issues.some((i) => i.code === "x.media.tooManyImages")).toBe(true);

    const pollMedia = validateXPost({
      text: "poll",
      media: [{ path: imgPath }],
      poll: { options: ["A", "B"], durationMinutes: 60 },
    });
    expect(pollMedia.valid).toBe(false);
    expect(pollMedia.issues.some((i) => i.code === "x.poll.mutuallyExclusive")).toBe(true);

    const nullPost = validateXPost(null as never, { checkFiles: false });
    expect(nullPost.valid).toBe(false);
    expect(nullPost.issues.some((i) => i.code === "x.input.invalid")).toBe(true);

    const nullMedia = validateXPost({ text: "bad media", media: [null as never] }, { checkFiles: false });
    expect(nullMedia.valid).toBe(false);
    expect(nullMedia.issues.some((i) => i.code === "x.media.invalidItem")).toBe(true);

    const threadFile = path.join(dir, "thread-null.json");
    await writeFile(threadFile, JSON.stringify([null]));
    const threadRes = await execCli(["x", "thread", "--dry-run", "--raw-media", threadFile]);
    expect(threadRes.code).toBe(CLI_EXIT_CODES.USAGE_OR_VALIDATION);
    expect(JSON.parse(threadRes.stdout).results[0].issues[0].code).toBe("x.input.invalid");
  });

  it("rejects unsupported min_faves: operator in X API v2 search queries offline", () => {
    const bad = validateXSearchQuery("typescript min_faves:100");
    expect(bad.valid).toBe(false);
    expect(bad.issues.some((i) => i.code === "x.search.unsupportedOperator")).toBe(true);

    const good = validateXSearchQuery("from:nao7sep -is:retweet");
    expect(good.valid).toBe(true);
    const badAlt = validateXPost(
      { text: "hi", media: [{ path: "a.png", altText: 123 as unknown as string }] },
      { checkFiles: false },
    );
    expect(badAlt.valid).toBe(false);
    expect(badAlt.issues.some((i) => i.code === "x.media.altInvalid")).toBe(true);
  });
});

describe("XAuthProvider", () => {
  it("builds deterministic OAuth 1.0a HMAC-SHA1 headers and selects OAuth 1.0a vs App Bearer correctly", async () => {
    const hdr = buildOAuth1Header(
      "POST",
      "https://api.x.com/2/tweets",
      {
        consumerKey: "ck",
        consumerSecret: "cs",
        accessToken: "at",
        accessTokenSecret: "as",
      },
      { timestampSec: 1700000000, nonce: "fixednonce" },
    );
    expect(hdr.startsWith("OAuth ")).toBe(true);
    expect(hdr).toContain('oauth_consumer_key="ck"');
    expect(hdr).toContain('oauth_signature_method="HMAC-SHA1"');

    const bearerOnly: XCredentials = {
      format: "pubkit/x-credentials@1",
      app: { bearerToken: "app-bearer-tok" },
    };
    const bearerAuth = new XAuthProvider({ credentials: bearerOnly });
    expect(
      bearerAuth.resolveAuthHeader("GET", "https://api.x.com/2/tweets/search/recent", "app-or-read-any"),
    ).toBe("Bearer app-bearer-tok");
    expect(() =>
      bearerAuth.resolveAuthHeader("POST", "https://api.x.com/2/tweets", "user-any"),
    ).toThrowError(expect.objectContaining({ code: "auth.missing" }));

    const dualBlock: XCredentials = {
      format: "pubkit/x-credentials@1",
      app: { bearerToken: "app-bearer-tok" },
      oauth1: {
        consumerKey: "ck",
        consumerSecret: "cs",
        accessToken: "at",
        accessTokenSecret: "as",
      },
    };
    const dualAuth = new XAuthProvider({ credentials: dualBlock });
    expect(
      dualAuth.resolveAuthHeader("GET", "https://api.x.com/2/tweets/search/recent", "read-any").startsWith(
        "OAuth ",
      ),
    ).toBe(true);
    expect(
      dualAuth.resolveAuthHeader("GET", "https://api.x.com/2/tweets/search/all", "app-or-read-any"),
    ).toBe("Bearer app-bearer-tok");
  });
});
