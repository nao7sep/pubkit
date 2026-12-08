import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  HttpTransport,
  SessionStore,
  isPubKitError,
  type XCredentials,
} from "../../../src/core/index.ts";
import {
  XAuthProvider,
  X_PPU_POST_NO_URL_USD,
  X_PPU_POST_WITH_URL_USD,
  buildOAuth1Header,
  computeXWeightedLength,
  validateXPost,
  validateXSearchQuery,
} from "../../../src/platforms/x/index.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pubkit-x-val-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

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
    const dir = await makeTempDir();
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
  });

  it("rejects unsupported min_faves: operator in X API v2 search queries offline", () => {
    const bad = validateXSearchQuery("typescript min_faves:100");
    expect(bad.valid).toBe(false);
    expect(bad.issues.some((i) => i.code === "x.search.unsupportedOperator")).toBe(true);

    const good = validateXSearchQuery("from:nao7sep -is:retweet");
    expect(good.valid).toBe(true);
  });
});

describe("XAuthProvider", () => {
  it("builds deterministic OAuth 1.0a HMAC-SHA1 headers and enforces oauth2-only capabilities", async () => {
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

    const creds: XCredentials = {
      format: "pubkit/x-credentials@1",
      oauth1: {
        consumerKey: "ck",
        consumerSecret: "cs",
        accessToken: "at",
        accessTokenSecret: "as",
      },
    };
    const auth = new XAuthProvider({
      credentials: creds,
      baseUrl: "https://api.x.com",
      http: new HttpTransport({ fetch: async () => new Response("{}") }),
    });

    await expect(
      auth.resolveAuthHeader("GET", "https://api.x.com/2/users/1/bookmarks", "oauth2-only"),
    ).rejects.toSatisfy((err: unknown) => isPubKitError(err) && err.code === "auth.scopeMissing");
  });

  it("rotates expired OAuth 2.0 refresh tokens via SessionStore lockfile", async () => {
    const dir = await makeTempDir();
    const sessionFile = path.join(dir, "x-oauth2-session.json");
    let refreshCalls = 0;

    const http = new HttpTransport({
      fetch: async () => {
        refreshCalls += 1;
        return new Response(
          JSON.stringify({
            access_token: "new-o2-access",
            refresh_token: "new-o2-refresh",
            expires_in: 7200,
          }),
          { status: 200 },
        );
      },
    });
    const creds: XCredentials = {
      format: "pubkit/x-credentials@1",
      oauth2: {
        clientId: "cid",
        clientSecret: "csec",
        accessToken: "expired-token",
        refreshToken: "old-refresh",
        expiresAt: "2020-01-01T00:00:00Z",
      },
    };
    const auth = new XAuthProvider({
      credentials: creds,
      baseUrl: "https://api.x.com",
      http,
      sessionStore: new SessionStore({ platform: "x", sessionFile }),
      now: () => Date.parse("2026-12-08T10:00:00Z"),
    });

    const header1 = await auth.resolveAuthHeader("GET", "https://api.x.com/2/users/1/bookmarks", "oauth2-only");
    const header2 = await auth.resolveAuthHeader("GET", "https://api.x.com/2/users/1/bookmarks", "oauth2-only");
    expect(header1).toBe("Bearer new-o2-access");
    expect(header2).toBe("Bearer new-o2-access");
    expect(refreshCalls).toBe(1);
  });
});
