import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli.ts";
import {
  CLI_EXIT_CODES,
  REDACTED,
  SESSION_FORMAT,
  SYNC_STATE_FORMAT,
  SessionStore,
  canonicalJson,
  encodeObfSecret,
  readSyncState,
  redactString,
  stripVolatileUrlQuery,
  writeSyncState,
} from "../../src/core/index.ts";
import { createBlueskyClient, detectBlueskyFacets } from "../../src/platforms/bluesky/index.ts";
import { createInstagramClient, validateInstagramPost } from "../../src/platforms/instagram/index.ts";
import { createThreadsClient, extractUniqueLinks } from "../../src/platforms/threads/index.ts";
import { computeXWeightedLength, createXClient } from "../../src/platforms/x/index.ts";

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pubkit-p2-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 2 security, data-loss, and protocol regressions", () => {
  it("S1: refuses to burn X OAuth 2.0 single-use refresh token without a file-backed SessionStore", async () => {
    let fetchCalled = false;
    const client = createXClient({
      credentials: {
        format: "pubkit/x-credentials@1",
        oauth2: {
          clientId: "cid-1",
          accessToken: "expired-tok",
          refreshToken: "single-use-ref",
          expiresAt: "2020-01-01T00:00:00.000Z",
        },
      },
      now: () => Date.parse("2026-12-08T12:00:00Z"),
      fetch: async () => {
        fetchCalled = true;
        return new Response("{}", { status: 200 });
      },
    });
    await expect(client.getBookmarks()).rejects.toMatchObject({ code: "auth.missing" });
    expect(fetchCalled).toBe(false);
  });

  it("S2: rejects reusing SessionStore or SyncState across different accounts or authModes", async () => {
    const dir = makeTmp();
    const sessionFile = path.join(dir, "sess.json");
    const storeA = new SessionStore({ platform: "instagram", sessionFile, binding: { accountId: "111", authMode: "instagram-login" } });
    await storeA.save({
      format: SESSION_FORMAT,
      platform: "instagram",
      accountId: "111",
      authMode: "instagram-login",
      accessToken: "tok-a",
    });

    const storeB = new SessionStore({ platform: "instagram", sessionFile, binding: { accountId: "222", authMode: "instagram-login" } });
    await expect(storeB.load()).rejects.toMatchObject({ code: "store.invalid" });

    const storeWrongMode = new SessionStore({ platform: "instagram", sessionFile, binding: { accountId: "111", authMode: "facebook-login" } });
    await expect(storeWrongMode.load()).rejects.toMatchObject({ code: "store.invalid" });

    const stateFile = path.join(dir, "sync-state.json");
    await writeSyncState(stateFile, {
      format: SYNC_STATE_FORMAT,
      platform: "x",
      accountId: "user-a",
      newestId: "100",
      newestCreatedAt: "2026-12-08T00:00:00.000Z",
      lastSyncAt: "2026-12-08T00:00:00.000Z",
      knownIds: ["100"],
    });
    await expect(readSyncState(stateFile, { platform: "x", accountId: "user-b" })).rejects.toMatchObject({
      code: "store.invalid",
    });
  });

  it("S3: rejects non-HTTPS Bluesky PDS endpoints and unverified handle->DID redirects", async () => {
    const httpClient = createBlueskyClient({
      credentials: {
        format: "pubkit/bluesky-credentials@1",
        account: { did: "did:plc:abc", pdsEndpoint: "http://evil.example.com" },
        auth: { appPassword: "xxxx-xxxx-xxxx-xxxx" },
      },
    });
    await expect(httpClient.resolveIdentity()).rejects.toMatchObject({ code: "auth.failed" });

    const unpinnedClient = createBlueskyClient({
      credentials: {
        format: "pubkit/bluesky-credentials@1",
        account: { handle: "victim.bsky.social" },
        auth: { appPassword: "xxxx-xxxx-xxxx-xxxx" },
      },
      fetch: async (input) => {
        const u = String(input);
        if (u.includes("resolveHandle")) {
          return new Response(JSON.stringify({ did: "did:plc:hijacked" }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            id: "did:plc:hijacked",
            alsoKnownAs: ["at://attacker.example.com"],
            service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://evil.pds.test" }],
          }),
          { status: 200 },
        );
      },
    });
    await expect(unpinnedClient.resolveIdentity()).rejects.toMatchObject({ code: "auth.failed" });
  });

  it("S5/S6/S7/M7: preserves archived sha256/metrics on re-sync, throws on corrupt JSON in refreshMetrics, never advances since_id on truncation, and keeps zero-diff sync-state on no-op", async () => {
    const dir = makeTmp();
    const postsDir = path.join(dir, "posts");
    const metadataDir = path.join(dir, "meta");
    const imagesDir = path.join(dir, "images");
    const nowMs = Date.parse("2026-12-08T12:00:00Z");

    let hasNextToken = true;
    const client = createXClient({
      credentials: {
        format: "pubkit/x-credentials@1",
        account: { userId: "1", username: "u" },
        oauth1: { consumerKey: "ck", consumerSecret: "cs", accessToken: "at", accessTokenSecret: "as" },
      },
      now: () => nowMs,
      fetch: async (input) => {
        const u = String(input);
        if (u.includes("/2/users/1/tweets")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "2001",
                  created_at: "2026-12-08T01:00:00.000Z",
                  text: "With photo",
                  attachments: { media_keys: ["3_1"] },
                  public_metrics: { retweet_count: 0, reply_count: 0, like_count: 5, quote_count: 0, bookmark_count: 0, impression_count: 10 },
                  non_public_metrics: { impression_count: 99, engagements: 7 },
                },
              ],
              meta: { newest_id: "2001", ...(hasNextToken ? { next_token: "more-older" } : {}) },
            }),
            { status: 200 },
          );
        }
        if (u.includes("/2/tweets?ids=2001") && u.includes("attachments.media_keys")) {
          return new Response(
            JSON.stringify({
              data: [{ id: "2001", created_at: "2026-12-08T01:00:00.000Z", text: "With photo", attachments: { media_keys: ["3_1"] } }],
              includes: { media: [{ media_key: "3_1", type: "photo", url: "https://pbs.twimg.com/media/x.jpg" }] },
            }),
            { status: 200 },
          );
        }
        if (u === "https://pbs.twimg.com/media/x.jpg?name=orig") {
          return new Response(Buffer.from("JPEG-PAYLOAD"), { status: 200, headers: { "content-type": "image/jpeg" } });
        }
        if (u.includes("/2/tweets?ids=2001")) {
          return new Response(
            JSON.stringify({
              data: [{ id: "2001", created_at: "2026-12-08T01:00:00.000Z", text: "With photo", public_metrics: { retweet_count: 0, reply_count: 0, like_count: 8, quote_count: 0, bookmark_count: 0, impression_count: 12 } }],
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 404 });
      },
    });

    const layout = { postsDir, metadataDir, imagesDir };
    // Truncated sync (hasMore=true) must NOT advance newestId watermark past older unfetched pages (S5)!
    const rTrunc = await client.sync(layout, { maxPages: 1, downloadMedia: true, includePrivateMetrics: true });
    expect(rTrunc.hasMore).toBe(true);
    expect(rTrunc.state.newestId).toBeNull();
    expect(rTrunc.mediaDownloaded).toBe(1);

    const metaPath = path.join(metadataDir, "2026/12/2001.meta.json");
    const meta1 = JSON.parse(readFileSync(metaPath, "utf8"));
    expect(meta1.media[0].sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(meta1.nonPublicMetrics.impressionCount).toBe(99);

    // Re-sync with refreshExisting & without includePrivateMetrics MUST preserve sha256 AND nonPublicMetrics (S6)!
    hasNextToken = false;
    const rRefresh = await client.sync(layout, { refreshExisting: true, downloadMedia: true });
    expect(rRefresh.mediaSkipped).toBe(1);
    const meta2 = JSON.parse(readFileSync(metaPath, "utf8"));
    expect(meta2.media[0].sha256).toBe(meta1.media[0].sha256);
    expect(meta2.media[0].bytes).toBe(meta1.media[0].bytes);
    expect(meta2.nonPublicMetrics.impressionCount).toBe(99);

    // No-op incremental sync must leave sync-state.json byte-identical (M7)!
    const stateBefore = readFileSync(path.join(postsDir, "sync-state.json"), "utf8");
    const rNoop = await client.sync(layout, { downloadMedia: true });
    expect(rNoop.written).toBe(0);
    expect(readFileSync(path.join(postsDir, "sync-state.json"), "utf8")).toBe(stateBefore);

    // Corrupt meta JSON MUST throw store.invalid in refreshMetrics instead of overwriting with a stub (S7)!
    writeFileSync(metaPath, "{ broken json");
    await expect(client.refreshMetrics(layout, { ids: ["2001"] })).rejects.toMatchObject({ code: "store.invalid" });
  });

  it("S8/S11/S12/P12: redacts percent-encoded Bearer & oauth_consumer_key, rejects --dry-run on delete and --text on instagram post, infers trial-reel for --trial-strategy", async () => {
    const redacted = redactString(
      'Authorization: Bearer AAAA%2B%2F%3Dsecret999 OAuth oauth_consumer_key="CK_LIVE_123", oauth_signature="SIG_456"',
    );
    expect(redacted).not.toContain("secret999");
    expect(redacted).not.toContain("CK_LIVE_123");
    expect(redacted).not.toContain("SIG_456");
    expect(redacted).toContain(REDACTED);

    // S11: --dry-run on delete must fail with exit 2 (not execute live!)
    const deleteDryCode = await runCli(["x", "delete", "123", "--dry-run"], undefined, {
      stdout: () => {},
      stderr: () => {},
    });
    expect(deleteDryCode).toBe(CLI_EXIT_CODES.USAGE_OR_VALIDATION);

    // S12: --text on instagram post must fail with exit 2 (not publish empty caption!)
    const igTextCode = await runCli(
      ["instagram", "validate", "--image-url", "https://cdn.example.com/a.jpg", "--text", "Wrong flag"],
      undefined,
      { stdout: () => {}, stderr: () => {} },
    );
    expect(igTextCode).toBe(CLI_EXIT_CODES.USAGE_OR_VALIDATION);

    // S12: --trial-strategy without --kind infers trial-reel (never silently publishes a public Reel!)
    const igOut: string[] = [];
    const igTrialCode = await runCli(
      ["instagram", "validate", "--video-url", "https://cdn.example.com/v.mp4", "--trial-strategy", "MANUAL"],
      undefined,
      { stdout: (s) => igOut.push(s), stderr: () => {} },
    );
    expect(igTrialCode).toBe(CLI_EXIT_CODES.SUCCESS);
    expect(JSON.parse(igOut.join("")).metrics.kind).toBe("trial-reel");

    // P12: unknown --kind fails validation (never returns valid: true)
    expect(validateInstagramPost({ kind: "unknown" as never }).valid).toBe(false);
  });

  it("S13/P5/P23: Instagram preserves live pub.id when firstComment fails, uses Story-safe insights metrics, and gates discoverProfile offline", async () => {
    const igLogin = createInstagramClient({
      credentials: {
        format: "pubkit/instagram-credentials@1",
        authMode: "instagram-login",
        account: { igUserId: "100" },
        auth: { accessToken: "tok" },
      },
      fetch: async (input) => {
        const u = String(input);
        if (u.includes("/insights?")) {
          // P5: Story insights must omit likes/comments/saved!
          expect(u).not.toContain("likes");
          expect(u).not.toContain("saved");
          return new Response(JSON.stringify({ data: [{ name: "views", values: [{ value: 42 }] }] }), { status: 200 });
        }
        return new Response("{}", { status: 200 });
      },
    });
    await expect(igLogin.discoverProfile("other")).rejects.toMatchObject({ code: "auth.scopeMissing" });
    const storyStats = await igLogin.getInsights("story-1", { isStory: true });
    expect(storyStats.views).toBe(42);

    // S13: media_publish succeeds, firstComment returns 403 -> returns published id + firstCommentError!
    const fbClient = createInstagramClient({
      credentials: {
        format: "pubkit/instagram-credentials@1",
        authMode: "facebook-login",
        account: { igUserId: "100" },
        auth: { accessToken: "tok" },
      },
      sleep: async () => {},
      fetch: async (input, init) => {
        const u = String(input);
        if (init?.method === "POST" && u.endsWith("/100/media")) {
          return new Response(JSON.stringify({ id: "cnt-1" }), { status: 200 });
        }
        if (u.includes("/cnt-1?")) {
          return new Response(JSON.stringify({ id: "cnt-1", status_code: "FINISHED" }), { status: 200 });
        }
        if (u.endsWith("/100/media_publish")) {
          return new Response(JSON.stringify({ id: "pub-live-999" }), { status: 200 });
        }
        if (u.endsWith("/pub-live-999/comments")) {
          return new Response(JSON.stringify({ error: { message: "No comment scope", code: 200 } }), { status: 403 });
        }
        return new Response("{}", { status: 500 });
      },
    });
    const res = await fbClient.post({
      kind: "photo",
      imageUrl: "https://cdn.example.com/a.jpg",
      caption: "Hello",
      firstComment: "Link in comment",
    });
    expect(res.id).toBe("pub-live-999");
    expect(res.firstCommentError?.code).toBe("auth.scopeMissing");
  });

  it("P2/P3/P9/P22: handles Meta proactive refresh fallback, unversioned refresh URL, threadgate/ghostPost thread preflight, CJK URLs, and case-sensitive Threads paths", async () => {
    // P9: X bare domains, flags, keycaps, copyright symbol
    const xLen = computeXWeightedLength("Check example.com/test 🇯🇵 1️⃣ ©");
    expect(xLen.urls).toEqual(["example.com/test"]);
    expect(xLen.weightedLength).toBe(6 + 23 + 1 + 2 + 1 + 2 + 1 + 1);

    // P9: Bluesky CJK-adjacent URL + balanced parens
    const facets = await detectBlueskyFacets("詳細はhttps://en.wikipedia.org/wiki/Foo_(bar)です");
    expect(facets).toHaveLength(1);
    expect(facets[0]!.features[0]).toEqual({
      $type: "app.bsky.richtext.facet#link",
      uri: "https://en.wikipedia.org/wiki/Foo_(bar)",
    });

    // P9: Threads preserves path case (youtu.be/Ab !== youtu.be/aB)
    expect(extractUniqueLinks("https://youtu.be/Ab https://youtu.be/aB")).toHaveLength(2);

    // P3: Bluesky thread preflight rejects threadgate on item 1 before posting item 0
    const bsky = createBlueskyClient({
      credentials: { format: "pubkit/bluesky-credentials@1", account: { did: "did:plc:abc" } },
    });
    expect(bsky.validateThread([{ text: "Root" }, { text: "Reply", threadgate: { allow: [] } }]).valid).toBe(false);

    // P3: Threads thread preflight rejects isGhostPost on multi-item chain
    // P2 & P22: Threads calls unversioned /refresh_access_token and falls back safely to still-valid token on 500
    let seenRefreshUrl = "";
    const th = createThreadsClient({
      credentials: {
        format: "pubkit/threads-credentials@1",
        account: { userId: "u1" },
        auth: {
          accessToken: "still-valid-token",
          issuedAt: "2026-11-01T00:00:00.000Z",
          expiresAt: "2026-12-10T00:00:00.000Z",
        },
      },
      now: () => Date.parse("2026-12-08T12:00:00Z"),
      fetch: async (input) => {
        const u = String(input);
        if (u.includes("refresh_access_token")) {
          seenRefreshUrl = u;
          return new Response(JSON.stringify({ error: { message: "Temporary 500" } }), { status: 500 });
        }
        if (u.includes("/me?")) {
          return new Response(JSON.stringify({ id: "u1", username: "alice" }), { status: 200 });
        }
        return new Response("{}", { status: 500 });
      },
    });
    expect(th.validateThread([{ text: "Ghost", isGhostPost: true }, { text: "Reply" }]).valid).toBe(false);
    const me = await th.getMe();
    expect(me.id).toBe("u1");
    expect(seenRefreshUrl).toMatch(/^https:\/\/graph\.threads\.net\/refresh_access_token\?/);
    expect(seenRefreshUrl).not.toContain("/v1.0/refresh_access_token");

    // K5: case-insensitive stripVolatileUrlQuery + S15 verbatim canonicalJson + __proto__ safety
    expect(stripVolatileUrlQuery("https://cdn.test/a.jpg?x-amz-signature=abc&Keep=1")).toBe("https://cdn.test/a.jpg?Keep=1");
    expect(canonicalJson({ text: "神", obf: encodeObfSecret("abc") })).toContain('"text": "神"');
  });
});
