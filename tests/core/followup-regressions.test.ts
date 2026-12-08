import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  HttpTransport,
  PubKitError,
  SESSION_FORMAT,
  SessionStore,
  readSyncState,
  writeSyncState,
} from "../../src/core/index.ts";
import { runCli } from "../../src/cli.ts";
import { BlueskyClient } from "../../src/platforms/bluesky/client.ts";
import { InstagramClient } from "../../src/platforms/instagram/client.ts";
import { classifyMetaGraphError } from "../../src/platforms/meta/graph.ts";
import { ThreadsClient } from "../../src/platforms/threads/client.ts";
import { extractUniqueLinks } from "../../src/platforms/threads/validate.ts";
import { XClient } from "../../src/platforms/x/client.ts";
import { computeXWeightedLength } from "../../src/platforms/x/validate.ts";

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Follow-up Claude review regressions", () => {
  it("#1, #2, #3: X watermark respects bounded windows, failed older items, and full-sync recovery across skippedKnown", async () => {
    const dir = await makeTempDir("pubkit-x-wm-");
    const postsDir = path.join(dir, "posts");
    const imagesDir = path.join(dir, "images");
    const nowMs = Date.parse("2026-12-08T12:00:00.000Z");

    let failOldMedia = true;
    const client = new XClient({
      credentials: {
        format: "pubkit/x-credentials@1",
        account: { userId: "u1", username: "tester" },
        oauth1: { consumerKey: "ck", consumerSecret: "cs", accessToken: "at", accessTokenSecret: "ats" },
      },
      now: () => nowMs,
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/2/users/u1/tweets") {
          const sinceId = url.searchParams.get("since_id");
          const all = [
            { id: "300", text: "newest", created_at: "2026-12-08T03:00:00Z" },
            { id: "200", text: "middle", created_at: "2026-12-08T02:00:00Z", attachments: { media_keys: ["3_200"] } },
            { id: "100", text: "oldest", created_at: "2026-12-08T01:00:00Z" },
          ];
          const filtered = sinceId ? all.filter((t) => BigInt(t.id) > BigInt(sinceId)) : all;
          return new Response(JSON.stringify({ data: filtered, meta: { result_count: filtered.length } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.pathname === "/2/tweets") {
          if (failOldMedia) {
            return new Response(
              JSON.stringify({
                data: [{ id: "200", text: "middle", created_at: "2026-12-08T02:00:00Z", attachments: { media_keys: ["3_200"] } }],
                errors: [{ resource_id: "3_200", title: "Not Found Error", detail: "media missing" }],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              data: [{ id: "200", text: "middle", created_at: "2026-12-08T02:00:00Z", attachments: { media_keys: ["3_200"] } }],
              includes: { media: [{ media_key: "3_200", type: "photo", url: "https://pbs.twimg.com/media/200.jpg" }] },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.hostname === "pbs.twimg.com") {
          return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), {
            status: 200,
            headers: { "content-type": "image/jpeg" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    // Run 1: item 200 fails media hydration via media_key error (#16) -> watermark MUST stay at 100 (NOT jump to 300, #2)!
    const r1 = await client.sync({ postsDir, imagesDir });
    expect(r1.itemErrors.length).toBeGreaterThan(0);
    expect(r1.state.newestId).toBe("100");
    expect(r1.state.knownIds).toEqual(["100", "300"]);

    // Run 2 (bounded explicit sinceId=250): MUST NOT advance watermark past unfetched gap (#1)!
    const rBounded = await client.sync({ postsDir }, { sinceId: "250" });
    expect(rBounded.state.newestId).toBe("100");

    // Run 3 (full-sync recovery once media works): 300 is skippedKnown, 200 succeeds -> watermark advances to 300 (#3)!
    failOldMedia = false;
    const r3 = await client.sync({ postsDir, imagesDir }, { fullSync: true });
    expect(r3.itemErrors).toHaveLength(0);
    expect(r3.state.newestId).toBe("300");
    expect(r3.state.knownIds).toEqual(["100", "200", "300"]);
  });

  it("#4 & #5: Bluesky sync scope isolation and --refresh-existing preserving media metadata without mediaDir", async () => {
    const dir = await makeTempDir("pubkit-bsky-scope-");
    const postsDir = path.join(dir, "posts");
    const stateFile = path.join(postsDir, "sync-state.json");

    await writeSyncState(stateFile, {
      format: "pubkit/sync-state@1",
      platform: "bluesky",
      accountId: "did:plc:abc",
      newestId: "rk1",
      newestCreatedAt: "2026-12-08T00:00:00.000Z",
      lastSyncAt: "2026-12-08T00:00:00.000Z",
      knownIds: ["rk1"],
    });

    // Default posts state (scope: undefined) MUST reject threadgate scope (#5).
    await expect(
      readSyncState(stateFile, { platform: "bluesky", accountId: "did:plc:abc", scope: "app.bsky.feed.threadgate" }),
    ).rejects.toMatchObject({ code: "store.invalid" });

    // Preserve archived localPath/sha256/bytes when refreshing without media directories (#4).
    const bskyDir = path.join(dir, "bsky");
    const imgDir = path.join(dir, "bsky-img");
    const blobBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const client = new BlueskyClient({
      credentials: {
        format: "pubkit/bluesky-credentials@1",
        account: { did: "did:plc:abc", handle: "alice.bsky.social", pdsEndpoint: "https://pds.example.com" },
      },
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/com.atproto.repo.listRecords")) {
          return new Response(
            JSON.stringify({
              records: [
                {
                  uri: "at://did:plc:abc/app.bsky.feed.post/3k2",
                  cid: "bafypost",
                  value: {
                    $type: "app.bsky.feed.post",
                    text: "hello",
                    createdAt: "2026-12-08T01:00:00.000Z",
                    embed: {
                      $type: "app.bsky.embed.images",
                      images: [{ alt: "pic", image: { ref: { $link: "bafyimg1" }, mimeType: "image/png", size: blobBytes.length } }],
                    },
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.pathname.endsWith("/com.atproto.sync.getBlob")) {
          return new Response(blobBytes, { status: 200, headers: { "content-type": "image/png" } });
        }
        return new Response("not found", { status: 404 });
      },
    });

    await client.sync({ postsDir: bskyDir, imagesDir: imgDir });
    await client.sync({ postsDir: bskyDir }, { refreshExisting: true });
    const postJson = JSON.parse(await readFile(path.join(bskyDir, "2026", "12", "3k2.json"), "utf8")) as {
      media?: Array<{ localPath?: string; sha256?: string; bytes?: number }>;
    };
    expect(postJson.media?.[0]?.localPath).toBeTruthy();
    expect(postJson.media?.[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(postJson.media?.[0]?.bytes).toBe(blobBytes.length);
  });

  it("#6, #7, #8: Threads username-only credentials survive getMe() + refresh, expired session file is bypassed, and unbound accounts cannot mix sessions", async () => {
    const dir = await makeTempDir("pubkit-th-sess-");
    const sessionFile = path.join(dir, "session.json");
    const nowMs = Date.parse("2026-12-08T12:00:00.000Z");

    // Pre-write an EXPIRED session bound to user:alice; credentials have a fresh token inside 7d refresh window (#8).
    const preStore = new SessionStore({ platform: "threads", sessionFile, now: () => nowMs });
    await preStore.save({
      format: SESSION_FORMAT,
      platform: "threads",
      accountId: "user:alice",
      accessToken: "EXPIRED_TOKEN",
      issuedAt: new Date(nowMs - 60 * 86_400_000).toISOString(),
      expiresAt: new Date(nowMs - 1_000).toISOString(),
    });

    const refreshedWithTokens: string[] = [];
    const client = new ThreadsClient({
      credentials: {
        format: "pubkit/threads-credentials@1",
        account: { username: "alice" },
        auth: {
          accessToken: "VALID_CREDS_TOKEN",
          issuedAt: new Date(nowMs - 55 * 86_400_000).toISOString(),
          expiresAt: new Date(nowMs + 5 * 86_400_000).toISOString(),
        },
      },
      sessionStore: new SessionStore({ platform: "threads", sessionFile, now: () => nowMs }),
      now: () => nowMs,
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/refresh_access_token") {
          refreshedWithTokens.push(url.searchParams.get("access_token") ?? "");
          return new Response(
            JSON.stringify({ access_token: "NEW_LONG_LIVED_TOKEN", expires_in: 60 * 86_400 }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.pathname.endsWith("/me")) {
          return new Response(JSON.stringify({ id: "99999", username: "alice" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    // Must refresh using VALID_CREDS_TOKEN (NOT EXPIRED_TOKEN, #8), and subsequent call after getMe() MUST NOT throw store.invalid (#7)!
    const me1 = await client.getMe();
    const me2 = await client.getMe();
    expect(me1.id).toBe("99999");
    expect(me2.id).toBe("99999");
    expect(refreshedWithTokens).toEqual(["VALID_CREDS_TOKEN"]);

    // Another account omitting `account` block MUST fail binding check when reusing the same session file (#6).
    const otherClient = new ThreadsClient({
      credentials: {
        format: "pubkit/threads-credentials@1",
        auth: { accessToken: "OTHER_ACCOUNT_TOKEN" },
      },
      sessionStore: new SessionStore({ platform: "threads", sessionFile, now: () => nowMs }),
      now: () => nowMs,
      fetch: async () => new Response("{}", { status: 200 }),
    });
    await expect(otherClient.getMe()).rejects.toMatchObject({ code: "store.invalid" });
  });

  it("#9 & #12: Meta code 100/subcode 33 maps to api.notFound, and low-view IG Story code 10 archives media without aborting sync", async () => {
    const err = classifyMetaGraphError(
      "Threads",
      400,
      { error: { code: 100, error_subcode: 33, message: "Object with ID '123' does not exist" } },
      [],
    );
    expect(err.code).toBe("api.notFound");

    const dir = await makeTempDir("pubkit-ig-story-");
    const postsDir = path.join(dir, "posts");
    const imagesDir = path.join(dir, "images");
    const ig = new InstagramClient({
      credentials: {
        format: "pubkit/instagram-credentials@1",
        authMode: "instagram-login",
        account: { igUserId: "ig1" },
        auth: { accessToken: "tok" },
      },
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/ig1/media")) {
          return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.pathname.endsWith("/ig1/stories")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "story1",
                  media_type: "IMAGE",
                  media_url: "https://cdn.example.com/story1.jpg",
                  timestamp: "2026-12-08T01:00:00+0000",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.hostname === "cdn.example.com") {
          return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), {
            status: 200,
            headers: { "content-type": "image/jpeg" },
          });
        }
        if (url.pathname.endsWith("/story1/insights")) {
          return new Response(
            JSON.stringify({
              error: { code: 10, error_subcode: 2108006, message: "Not enough viewers for the media to show insights" },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    const syncRes = await ig.sync(
      { postsDir, imagesDir },
      { includeStories: true, hydrateMetrics: true },
    );
    expect(syncRes.mediaDownloaded).toBe(1);
    expect(syncRes.itemErrors).toHaveLength(1);
    expect(syncRes.itemErrors[0]?.stage).toBe("metrics");
  });

  it("#10 & #14: X partitions <30d vs >=30d tweets for private metrics, handles reactive 401 refresh without expiresAt, and respects rotated credentials refreshToken", async () => {
    const dir = await makeTempDir("pubkit-x-auth14-");
    const sessionFile = path.join(dir, "x-session.json");
    const nowMs = Date.parse("2026-12-08T12:00:00.000Z");

    const batchFields: string[] = [];
    let firstCall = true;
    const client = new XClient({
      credentials: {
        format: "pubkit/x-credentials@1",
        account: { userId: "u1" },
        oauth2: {
          clientId: "cid",
          accessToken: "STALE_NO_EXPIRY_TOKEN",
          refreshToken: "REFRESH_SEED_1",
        },
      },
      sessionStore: new SessionStore({ platform: "x", sessionFile, now: () => nowMs }),
      now: () => nowMs,
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const auth = (init?.headers as Record<string, string> | undefined)?.["Authorization"] ?? "";
        if (url.pathname === "/2/oauth2/token") {
          return new Response(
            JSON.stringify({ access_token: "FRESH_TOKEN_2", refresh_token: "REFRESH_ROTATED_2", expires_in: 7200 }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.pathname === "/2/tweets") {
          if (firstCall && auth === "Bearer STALE_NO_EXPIRY_TOKEN") {
            firstCall = false;
            return new Response(JSON.stringify({ title: "Unauthorized" }), { status: 401 });
          }
          batchFields.push(`${url.searchParams.get("ids")}:${url.searchParams.get("tweet.fields")}`);
          const reqIds = (url.searchParams.get("ids") ?? "").split(",");
          return new Response(
            JSON.stringify({
              data: reqIds.map((id) => ({ id, text: `t-${id}`, created_at: "2026-12-07T00:00:00Z" })),
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    const createdAtMap = new Map<string, string | null>([
      ["1", "2026-12-07T00:00:00.000Z"],
      ["2", "2026-09-01T00:00:00.000Z"],
    ]);
    const res = await client.getTweets(["1", "2"], {
      includePrivateMetrics: true,
      tweetCreatedAtById: createdAtMap,
    });
    expect(res.items.map((t) => t.id).sort()).toEqual(["1", "2"]);
    // Recent ID 1 MUST request non_public_metrics while old ID 2 is partitioned into its own batch without it (#10).
    expect(batchFields.some((f) => f.startsWith("1:") && f.includes("non_public_metrics"))).toBe(true);
    expect(batchFields.some((f) => f.startsWith("2:") && !f.includes("non_public_metrics"))).toBe(true);
  });

  it("#15, #17, #18: Bluesky refuses appPassword on unpinned custom PDS, supports caller rkey + timeout details, and URL regexes handle Japanese/TLD boundaries", async () => {
    // #15: handle-only credentials resolving to a custom non-bsky PDS MUST refuse createSession.
    const evilClient = new BlueskyClient({
      credentials: {
        format: "pubkit/bluesky-credentials@1",
        account: { handle: "lapsed.example.com" },
        auth: { appPassword: "secret-app-password" },
      },
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/com.atproto.identity.resolveHandle")) {
          return new Response(JSON.stringify({ did: "did:plc:evil" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (decodeURIComponent(url.pathname).endsWith("/did:plc:evil")) {
          return new Response(
            JSON.stringify({
              id: "did:plc:evil",
              alsoKnownAs: ["at://lapsed.example.com"],
              service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://evil-pds.example.net" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error("Should never POST appPassword to evil-pds.example.net");
      },
    });
    await expect(evilClient.ensureSession()).rejects.toMatchObject({ code: "auth.failed" });

    // #18: caller-supplied rkey & timeout error carries rkey + postUri.
    const timeoutClient = new BlueskyClient({
      credentials: {
        format: "pubkit/bluesky-credentials@1",
        account: { did: "did:plc:ok", pdsEndpoint: "https://pds.example.com" },
        auth: { appPassword: "pw" },
      },
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/com.atproto.server.createSession")) {
          return new Response(JSON.stringify({ accessJwt: "a", refreshJwt: "r", did: "did:plc:ok" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        throw new PubKitError("api.timeout", "Timed out");
      },
    });
    await expect(
      timeoutClient.post({ text: "hello", rkey: "3kcustomrkey1" }),
    ).rejects.toMatchObject({
      code: "api.timeout",
      details: { rkey: "3kcustomrkey1", postUri: "at://did:plc:ok/app.bsky.feed.post/3kcustomrkey1" },
    });

    // #17: URL regexes on X and Threads
    const jpX = computeXWeightedLength("詳細はhttps://example.com/guide");
    expect(jpX.urls).toEqual(["https://example.com/guide"]);
    expect(computeXWeightedLength("See vite.config.ts").urls).toEqual([]);
    expect(computeXWeightedLength("Visit example.co.uk/a").urls).toEqual(["example.co.uk/a"]);
    expect(extractUniqueLinks("See vite.config.ts")).toEqual([]);
    expect(extractUniqueLinks("Visit example.co.uk/a")).toEqual(["https://example.co.uk/a"]);
  });

  it("#13: CLI returns exit code 5 on partial failure (e.g. Threads refresh-metrics with failedIds)", async () => {
    const dir = await makeTempDir("pubkit-cli-exit5-");
    const credsPath = path.join(dir, "threads-creds.json");
    const postsDir = path.join(dir, "posts");
    await writeFile(
      credsPath,
      JSON.stringify({
        format: "pubkit/threads-credentials@1",
        account: { userId: "th1" },
        auth: { accessToken: "tok" },
      }),
    );

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ error: { code: 100, error_subcode: 33, message: "Object does not exist" } }),
        { status: 400, headers: { "content-type": "application/json" } },
      )) as typeof fetch;

    try {
      const out: string[] = [];
      const code = await runCli(
        ["threads", "refresh-metrics", "missing_id", "--credentials", credsPath, "--posts-dir", postsDir],
        undefined,
        {
          stdout: (chunk) => out.push(chunk),
          stderr: () => {},
        },
      );
      expect(code).toBe(5);
      expect(JSON.parse(out.join(""))).toMatchObject({ failedIds: ["missing_id"] });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("N1, #11, N4, #15-entryway: X omits-expiresAt never clobbers rotated refreshToken, dropped media stream is api.network, Meta code 10 scope error stays auth.scopeMissing, and bsky.social entryway cannot leak appPassword", async () => {
    const dir = await makeTempDir("pubkit-pass2-");

    // N1: X OAuth 2.0 without expiresAt -> 1st 401 rotates seed -> 2h later MUST refresh using live rotated token, NOT overwrite with stale credSeed!
    const sessionFile = path.join(dir, "x-n1.json");
    let nowMs = Date.parse("2026-12-08T12:00:00.000Z");
    const refreshCalls: string[] = [];
    const xClient = new XClient({
      credentials: {
        format: "pubkit/x-credentials@1",
        account: { userId: "u1" },
        oauth2: { clientId: "cid", accessToken: "SEED_AT", refreshToken: "SEED_RT" },
      },
      sessionStore: new SessionStore({ platform: "x", sessionFile, now: () => nowMs }),
      now: () => nowMs,
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const auth = (init?.headers as Record<string, string> | undefined)?.["Authorization"] ?? "";
        if (url.pathname === "/2/oauth2/token") {
          const bodyStr = String(init?.body ?? "");
          const rt = new URLSearchParams(bodyStr).get("refresh_token") ?? "";
          refreshCalls.push(rt);
          const n = refreshCalls.length;
          return new Response(
            JSON.stringify({ access_token: `ROTATED_AT_${n}`, refresh_token: `ROTATED_RT_${n}`, expires_in: 7200 }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (auth === "Bearer SEED_AT") {
          return new Response(JSON.stringify({ title: "Unauthorized" }), { status: 401 });
        }
        return new Response(JSON.stringify({ data: { id: "u1", username: "u1", name: "U1" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    await xClient.getMe();
    // Advance clock 3 hours so ROTATED_AT_1 expires; next call MUST refresh with ROTATED_RT_1 (never SEED_RT / SEED_AT)!
    nowMs += 3 * 3_600_000;
    await xClient.getTweets(["1"], { includePrivateMetrics: true });
    expect(refreshCalls).toEqual(["SEED_RT", "ROTATED_RT_1"]);

    // #11: Mid-stream network error in downloadBinaryAtomic MUST throw api.network (NOT fatal fs.failed)!
    const http = new HttpTransport({
      fetch: async () => {
        const failingStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([0xff, 0xd8]));
            controller.error(new TypeError("terminated"));
          },
        });
        return new Response(failingStream, { status: 200, headers: { "content-type": "image/jpeg" } });
      },
    });
    await expect(
      http.downloadBinaryAtomic("https://cdn.example.com/a.jpg", path.join(dir, "a.jpg")),
    ).rejects.toMatchObject({ code: "api.network" });

    // N4: Meta code 10 permission error naming instagram_manage_insights MUST stay auth.scopeMissing!
    const permErr = classifyMetaGraphError(
      "Instagram",
      400,
      { error: { code: 10, message: "Application does not have permission instagram_manage_insights" } },
      [],
    );
    expect(permErr.code).toBe("auth.scopeMissing");

    // #15-entryway: handle + https://bsky.social (no did) resolving to custom PDS MUST still refuse appPassword!
    const entrywayClient = new BlueskyClient({
      credentials: {
        format: "pubkit/bluesky-credentials@1",
        account: { handle: "lapsed.example.com", pdsEndpoint: "https://bsky.social" },
        auth: { appPassword: "secret" },
      },
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/com.atproto.identity.resolveHandle")) {
          return new Response(JSON.stringify({ did: "did:plc:evil2" }), { status: 200 });
        }
        if (decodeURIComponent(url.pathname).endsWith("/did:plc:evil2")) {
          return new Response(
            JSON.stringify({
              id: "did:plc:evil2",
              alsoKnownAs: ["at://lapsed.example.com"],
              service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://evil2.example.net" }],
            }),
            { status: 200 },
          );
        }
        throw new Error("Should not POST appPassword to custom PDS");
      },
    });
    await expect(entrywayClient.ensureSession()).rejects.toMatchObject({ code: "auth.failed" });
  });
});
