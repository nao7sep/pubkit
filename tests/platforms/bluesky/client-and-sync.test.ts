import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CLI_EXIT_CODES,
  SESSION_FORMAT,
  SYNC_STATE_FORMAT,
  SessionStore,
  decodeStoredSecret,
  resolveFfmpegBinary,
  type BlueskyCredentials,
} from "../../../src/core/index.ts";
import { writeSyncState } from "../../../src/core/storage.ts";
import { BlueskyClient } from "../../../src/platforms/bluesky/index.ts";
import { execCli, useTempDirs, withMockGlobalFetch } from "../../helpers.ts";

const makeTmp = useTempDirs("pubkit-bsky-client-");

function makeJwt(expSec: number): string {
  const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify({ exp: expSec })).toString("base64url");
  return `${h}.${p}.sig`;
}

function makeCreds(overrides?: Partial<BlueskyCredentials>): BlueskyCredentials {
  return {
    format: "pubkit/bluesky-credentials@1",
    account: {
      did: "did:plc:testaccount0000000000001",
      handle: "stale-old-handle.bsky.social",
      ...overrides?.account,
    },
    auth: {
      appPassword: "xxxx-xxxx-xxxx-xxxx",
      ...overrides?.auth,
    },
  };
}

describe("BlueskyClient session, publishing, video, threads, and sync", () => {
  it("resolves identity from permanent DID (ignoring stale handle), rotates single-use refreshSession, and falls back to createSession on Entryway", async () => {
    const dir = makeTmp();
    const sessionFile = path.join(dir, "bsky-session.json");
    const nowMs = Date.parse("2026-12-08T12:00:00Z");

    // Pre-seed expired accessToken + valid refreshToken
    writeFileSync(
      sessionFile,
      JSON.stringify({
        format: SESSION_FORMAT,
        platform: "bluesky",
        accountId: "did:plc:testaccount0000000000001",
        accessToken: makeJwt(Math.floor(nowMs / 1000) - 60),
        refreshToken: "old-refresh-token",
        issuedAt: "2026-12-08T09:00:00.000Z",
        expiresAt: "2026-12-08T11:59:00.000Z",
        endpoint: "https://shard01.us-west.host.bsky.network",
      }),
    );

    const calls: string[] = [];
    const client = new BlueskyClient({
      credentials: makeCreds(),
      now: () => nowMs,
      sessionStore: new SessionStore({ platform: "bluesky", sessionFile }),
      fetch: async (input, init) => {
        const url = String(input);
        calls.push(url);
        if (url.includes("plc.directory/did%3Aplc%3Atestaccount0000000000001")) {
          return new Response(
            JSON.stringify({
              id: "did:plc:testaccount0000000000001",
              alsoKnownAs: ["at://alice.bsky.social"],
              service: [
                {
                  id: "#atproto_pds",
                  type: "AtprotoPersonalDataServer",
                  serviceEndpoint: "https://shard01.us-west.host.bsky.network",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url === "https://bsky.social/xrpc/com.atproto.server.refreshSession") {
          const auth = (init?.headers as Record<string, string>)["Authorization"];
          expect(auth).toBe("Bearer old-refresh-token");
          return new Response(
            JSON.stringify({
              did: "did:plc:testaccount0000000000001",
              handle: "alice.bsky.social",
              accessJwt: makeJwt(Math.floor(nowMs / 1000) + 7200),
              refreshJwt: "new-rotated-refresh-token",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("unexpected", { status: 500 });
      },
    });

    const identity = await client.resolveIdentity();
    expect(identity.handle).toBe("alice.bsky.social");
    expect(identity.pdsEndpoint).toBe("https://shard01.us-west.host.bsky.network");

    const session = await client.ensureSession();
    expect(session.refreshToken).toBe("new-rotated-refresh-token");
    expect(calls).toContain("https://bsky.social/xrpc/com.atproto.server.refreshSession");
    const persisted = JSON.parse(readFileSync(sessionFile, "utf8")) as { refreshToken: string };
    expect(persisted.refreshToken.startsWith("obf:")).toBe(true);
    expect(decodeStoredSecret(persisted.refreshToken)).toBe("new-rotated-refresh-token");
  });

  it("preserves reply.root on 3-post threads + partial receipt", async () => {
    const nowMs = Date.parse("2026-12-08T12:00:00Z");
    const bodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    let createCount = 0;

    const client = new BlueskyClient({
      credentials: makeCreds({
        account: {
          did: "did:plc:testaccount0000000000001",
          handle: "alice.bsky.social",
          pdsEndpoint: "https://shard01.us-west.host.bsky.network",
        },
      }),
      now: () => nowMs,
      sleep: async () => {},
      fetch: async (input, init) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        bodies.push({ url, body });

        if (url.endsWith("/com.atproto.server.createSession")) {
          return new Response(
            JSON.stringify({
              did: "did:plc:testaccount0000000000001",
              handle: "alice.bsky.social",
              accessJwt: makeJwt(Math.floor(nowMs / 1000) + 7200),
              refreshJwt: "ref1",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/com.atproto.repo.createRecord")) {
          createCount += 1;
          return new Response(
            JSON.stringify({
              uri: `at://did:plc:testaccount0000000000001/app.bsky.feed.post/rkey${createCount}`,
              cid: `bafy${createCount}`,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("unexpected", { status: 500 });
      },
    });

    // 3-post thread chaining root/parent across createRecord calls
    const receipt = await client.thread([
      { text: "1/3 Root post" },
      { text: "2/3 Middle post" },
      { text: "3/3 Final post" },
    ]);

    expect(receipt.ok).toBe(true);
    expect(receipt.completed).toHaveLength(3);

    const createCalls = bodies.filter((b) => b.url.endsWith("/com.atproto.repo.createRecord"));
    expect(createCalls).toHaveLength(3);

    const post2Record = createCalls[1]!.body["record"] as { reply: { root: { cid: string }; parent: { cid: string } } };
    const post3Record = createCalls[2]!.body["record"] as { reply: { root: { cid: string }; parent: { cid: string } } };
    expect(post2Record.reply.root.cid).toBe("bafy1");
    expect(post2Record.reply.parent.cid).toBe("bafy1");
    // Crucial 3-level thread invariant: root stays post[0], parent advances to post[1]
    expect(post3Record.reply.root.cid).toBe("bafy1");
    expect(post3Record.reply.parent.cid).toBe("bafy2");

    // Partial failure receipt when item 2 fails after items 0 and 1 succeed
    let partialCount = 0;
    const partialClient = new BlueskyClient({
      credentials: makeCreds({
        account: {
          did: "did:plc:testaccount0000000000001",
          handle: "alice.bsky.social",
          pdsEndpoint: "https://shard01.us-west.host.bsky.network",
        },
      }),
      now: () => nowMs,
      sleep: async () => {},
      fetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/com.atproto.server.createSession")) {
          return new Response(
            JSON.stringify({
              did: "did:plc:testaccount0000000000001",
              handle: "alice.bsky.social",
              accessJwt: makeJwt(Math.floor(nowMs / 1000) + 7200),
              refreshJwt: "ref1",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/com.atproto.repo.createRecord")) {
          partialCount += 1;
          if (partialCount === 3) {
            return new Response(JSON.stringify({ error: "RateLimitExceeded", message: "Slow down" }), {
              status: 429,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(
            JSON.stringify({
              uri: `at://did:plc:testaccount0000000000001/app.bsky.feed.post/p${partialCount}`,
              cid: `bafyp${partialCount}`,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("unexpected", { status: 500 });
      },
    });
    const partialReceipt = await partialClient.thread([{ text: "A" }, { text: "B" }, { text: "C" }]);
    expect(partialReceipt.ok).toBe(false);
    expect(partialReceipt.partial).toBe(true);
    expect(partialReceipt.completed).toHaveLength(2);
    expect(partialReceipt.failedIndex).toBe(2);
    expect(partialReceipt.error?.code).toBe("api.rateLimited");
  });

  it("uploads video using exact getServiceAuth aud=did:web:<USER_PDS_HOST> & lxm=com.atproto.repo.uploadBlob", async () => {
    const dir = makeTmp();
    const mp4 = path.join(dir, "clip.mp4");
    execFileSync(resolveFfmpegBinary(), [
      "-y",
      "-hide_banner",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=64x48:d=0.5",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      mp4,
    ]);
    const nowMs = Date.parse("2026-12-08T12:00:00Z");

    let seenServiceAuthUrl = "";
    const registeredSecrets: string[] = [];
    let polls = 0;

    const client = new BlueskyClient({
      credentials: makeCreds({
        account: {
          did: "did:plc:testaccount0000000000001",
          handle: "alice.bsky.social",
          pdsEndpoint: "https://shard01.us-west.host.bsky.network",
        },
      }),
      logger: {
        addSecrets: (s) => registeredSecrets.push(...s),
        log: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
        flush: async () => {},
      },
      now: () => nowMs,
      sleep: async () => {},
      fetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/com.atproto.server.createSession")) {
          return new Response(
            JSON.stringify({
              did: "did:plc:testaccount0000000000001",
              handle: "alice.bsky.social",
              accessJwt: makeJwt(Math.floor(nowMs / 1000) + 7200),
              refreshJwt: "ref1",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/com.atproto.server.getServiceAuth")) {
          seenServiceAuthUrl = url;
          return new Response(JSON.stringify({ token: "service-jwt-xyz" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.startsWith("https://video.bsky.app/xrpc/app.bsky.video.uploadVideo")) {
          return new Response(JSON.stringify({ jobId: "job-777" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.startsWith("https://video.bsky.app/xrpc/app.bsky.video.getJobStatus")) {
          polls += 1;
          return new Response(
            JSON.stringify({
              jobStatus:
                polls === 1
                  ? { jobId: "job-777", state: "JOB_STATE_PROCESSING" }
                  : {
                      jobId: "job-777",
                      state: "JOB_STATE_COMPLETED",
                      blob: {
                        $type: "blob",
                        ref: { $link: "bafyvideo777" },
                        mimeType: "video/mp4",
                        size: 14,
                      },
                    },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/com.atproto.repo.createRecord")) {
          return new Response(
            JSON.stringify({
              uri: "at://did:plc:testaccount0000000000001/app.bsky.feed.post/vid1",
              cid: "bafypostvid",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("unexpected", { status: 500 });
      },
    });

    const created = await client.post({ text: "Video test", video: { path: mp4, alt: "clip" } });
    expect(created.rkey).toBe("vid1");
    expect(seenServiceAuthUrl).toContain(
      "aud=did%3Aweb%3Ashard01.us-west.host.bsky.network&lxm=com.atproto.repo.uploadBlob",
    );
    expect(registeredSecrets).toContain("service-jwt-xyz");
    expect(polls).toBe(2);
  });

  it("syncs authoritatively via listRecords, downloads lossless getBlob once with zero-HTTP cid dedup, and batches refreshMetrics", async () => {
    const dir = makeTmp();
    const postsDir = path.join(dir, "posts");
    const metadataDir = path.join(dir, "meta");
    const imagesDir = path.join(dir, "media/images");
    const nowMs = Date.parse("2026-12-08T12:00:00Z");

    let blobDownloads = 0;
    let likeCount = 5;

    const client = new BlueskyClient({
      credentials: {
        format: "pubkit/bluesky-credentials@1",
        account: {
          did: "did:plc:testaccount0000000000001",
          handle: "alice.bsky.social",
          pdsEndpoint: "https://shard01.us-west.host.bsky.network",
        },
      },
      now: () => nowMs,
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("/com.atproto.repo.listRecords")) {
          return new Response(
            JSON.stringify({
              records: [
                {
                  uri: "at://did:plc:testaccount0000000000001/app.bsky.feed.post/3kpost1",
                  cid: "bafypost1",
                  value: {
                    $type: "app.bsky.feed.post",
                    text: "Hello image",
                    createdAt: "2026-12-07T08:00:00.000Z",
                    embed: {
                      $type: "app.bsky.embed.images",
                      images: [
                        {
                          alt: "Sample",
                          image: {
                            $type: "blob",
                            ref: { $link: "bafkreiimg1" },
                            mimeType: "image/png",
                            size: 12,
                          },
                        },
                      ],
                    },
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/com.atproto.sync.getBlob")) {
          blobDownloads += 1;
          return new Response(Buffer.from("PNG-RAW-DATA"), {
            status: 200,
            headers: { "Content-Type": "image/png" },
          });
        }
        if (url.includes("/app.bsky.feed.getPosts")) {
          return new Response(
            JSON.stringify({
              posts: [
                {
                  uri: "at://did:plc:testaccount0000000000001/app.bsky.feed.post/3kpost1",
                  cid: "bafypost1",
                  author: { handle: "alice.bsky.social" },
                  record: { text: "Hello image", createdAt: "2026-12-07T08:00:00.000Z" },
                  likeCount,
                  repostCount: 1,
                  replyCount: 0,
                  quoteCount: 0,
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/com.atproto.identity.resolveHandle")) {
          return new Response(JSON.stringify({ did: "did:plc:feedauthor" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/app.bsky.feed.getFeed")) {
          expect(url).toContain(encodeURIComponent("at://did:plc:feedauthor/app.bsky.feed.generator/whats-hot"));
          return new Response(JSON.stringify({ feed: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("unexpected", { status: 500 });
      },
    });

    const layout = { postsDir, metadataDir, imagesDir };

    // 1st sync: writes post + meta + downloads blob
    const s1 = await client.sync(layout, { hydrateMetrics: true });
    expect(s1.written).toBe(1);
    expect(s1.mediaDownloaded).toBe(1);
    expect(blobDownloads).toBe(1);

    // 2nd sync with refreshExisting=true: CID file exists locally -> ZERO HTTP getBlob requests!
    const s2 = await client.sync(layout, { refreshExisting: true, hydrateMetrics: true });
    expect(s2.mediaDownloaded).toBe(0);
    expect(s2.mediaSkipped).toBe(1);
    expect(blobDownloads).toBe(1);

    // refreshMetrics updates only metadataDir file, leaves postsDir untouched
    const postBefore = readFileSync(path.join(postsDir, "2026/12/3kpost1.json"), "utf8");
    likeCount = 42;
    const r1 = await client.refreshMetrics(layout);
    expect(r1.updated).toBe(1);
    expect(readFileSync(path.join(postsDir, "2026/12/3kpost1.json"), "utf8")).toBe(postBefore);
    expect(JSON.parse(readFileSync(path.join(metadataDir, "2026/12/3kpost1.json"), "utf8")).metrics.likeCount).toBe(42);

    // Web feed URL auto-resolution
    const feed = await client.getFeed("https://bsky.app/profile/discover.bsky.social/feed/whats-hot");
    expect(feed.items).toEqual([]);

    // delete rejects non-post collections and invalid ATProto rkeys before hitting the network.
    await expect(
      client.delete("at://did:plc:testaccount0000000000001/app.bsky.feed.repost/3krep1"),
    ).rejects.toSatisfy((err: unknown) => err instanceof Error && err.message.includes("app.bsky.feed.post"));
    await expect(client.delete("")).rejects.toMatchObject({ code: "args.invalid" });
    await expect(client.delete(".")).rejects.toMatchObject({ code: "args.invalid" });
    await expect(client.delete("..")).rejects.toMatchObject({ code: "args.invalid" });
    await expect(
      client.delete("at://did:plc:testaccount0000000000001/app.bsky.feed.post/."),
    ).rejects.toMatchObject({ code: "args.invalid" });
  });

  it("wires `pubkit bluesky post --dry-run` and rejects duplicate --lang on `bluesky search`", async () => {
    const res = await execCli(["bluesky", "post", "--dry-run", "--text", "Hello Bluesky!"]);
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.validation.valid).toBe(true);
    expect(parsed.validation.metrics.graphemes).toBe(14);

    const dupLang = await execCli(["bluesky", "search", "hello", "--lang", "en", "--lang", "ja"]);
    expect(dupLang.code).toBe(CLI_EXIT_CODES.USAGE_OR_VALIDATION);
    expect(dupLang.stderr).toContain("--lang");
  });

  it("supports multi-page fullSync pagination, bounded cursor resume, and PARTIAL_FAILURE exit on refresh-metrics", async () => {
    const dir = makeTmp();
    const postsDir = path.join(dir, "posts");
    const knownIds = ["rk-0", "rk-1", "rk-2", "rk-3"];
    await writeSyncState(path.join(postsDir, "sync-state.json"), {
      format: SYNC_STATE_FORMAT,
      platform: "bluesky",
      accountId: "did:plc:testaccount0000000000001",
      newestId: null,
      newestCreatedAt: null,
      lastSyncAt: null,
      knownIds,
    });

    const totalPages = 3;
    const perPage = 2;
    const client = new BlueskyClient({
      credentials: makeCreds({
        account: {
          did: "did:plc:testaccount0000000000001",
          handle: "alice.bsky.social",
          pdsEndpoint: "https://shard01.us-west.host.bsky.network",
        },
      }),
      now: () => Date.parse("2026-12-08T12:00:00Z"),
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/com.atproto.server.createSession")) {
          return new Response(
            JSON.stringify({
              did: "did:plc:testaccount0000000000001",
              handle: "alice.bsky.social",
              accessJwt: makeJwt(Math.floor(Date.parse("2026-12-08T12:00:00Z") / 1000) + 7200),
              refreshJwt: "ref-full",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.pathname.endsWith("/com.atproto.repo.listRecords")) {
          const pageIdx = Number(url.searchParams.get("cursor") ?? "0");
          const records = Array.from({ length: perPage }, (_, j) => {
            const globalIdx = pageIdx * perPage + j;
            return {
              uri: `at://did:plc:testaccount0000000000001/app.bsky.feed.post/rk-${globalIdx}`,
              cid: `bafy-${globalIdx}`,
              value: {
                $type: "app.bsky.feed.post",
                text: `Post ${globalIdx}`,
                createdAt: `2026-11-01T00:00:0${globalIdx}.000Z`,
              },
            };
          });
          const nextCursor = pageIdx + 1 < totalPages ? String(pageIdx + 1) : undefined;
          return new Response(JSON.stringify({ records, ...(nextCursor ? { cursor: nextCursor } : {}) }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("unexpected", { status: 500 });
      },
    });

    const full = await client.sync({ postsDir }, { fullSync: true });
    expect(full.pagesFetched).toBe(3);
    expect(full.discovered).toBe(6);
    expect(full.skippedKnown).toBe(4);
    expect(full.written).toBe(2);
    expect(full.hasMore).toBe(false);
    expect(full.nextCursor).toBeNull();
    expect(full.state.newestCreatedAt).toBeTruthy();

    // Bounded sync + cursor resume keeps watermark un-advanced (boundedWindow)
    const boundedDir = path.join(dir, "bounded");
    const b1 = await client.sync({ postsDir: boundedDir }, { maxPages: 1 });
    expect(b1.pagesFetched).toBe(1);
    expect(b1.hasMore).toBe(true);
    expect(b1.nextCursor).toBe("1");
    expect(b1.state.newestCreatedAt).toBeNull();

    const b2 = await client.sync({ postsDir: boundedDir }, { cursor: b1.nextCursor!, maxPages: 1 });
    expect(b2.pagesFetched).toBe(1);
    expect(b2.discovered).toBe(2);
    expect(b2.hasMore).toBe(true);
    expect(b2.nextCursor).toBe("2");
    expect(b2.state.newestCreatedAt).toBeNull();

    // CLI refresh-metrics returns PARTIAL_FAILURE (5) when any requested URI is missing
    const credsPath = path.join(dir, "bsky-creds.json");
    writeFileSync(
      credsPath,
      JSON.stringify(
        makeCreds({
          account: {
            did: "did:plc:testaccount0000000000001",
            handle: "alice.bsky.social",
            pdsEndpoint: "https://shard01.us-west.host.bsky.network",
          },
        }),
      ),
    );
    await withMockGlobalFetch(
      (async (input) => {
        const url = String(input);
        if (url.includes("/com.atproto.server.createSession")) {
          return new Response(
            JSON.stringify({
              did: "did:plc:testaccount0000000000001",
              handle: "alice.bsky.social",
              accessJwt: makeJwt(Math.floor(Date.now() / 1000) + 7200),
              refreshJwt: "ref-cli",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ posts: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
      async () => {
        const cli = await execCli([
          "bluesky",
          "refresh-metrics",
          "at://did:plc:testaccount0000000000001/app.bsky.feed.post/missing1",
          "--credentials",
          credsPath,
          "--posts-dir",
          path.join(dir, "cli-posts"),
        ]);
        expect(cli.code).toBe(CLI_EXIT_CODES.PARTIAL_FAILURE);
        expect(JSON.parse(cli.stdout).notFoundUris).toEqual([
          "at://did:plc:testaccount0000000000001/app.bsky.feed.post/missing1",
        ]);
      },
    );
  });

  it("keeps tail rows on already-fetched pages when maxItems is exceeded and trims whitespace cursors once", async () => {
    const dir = makeTmp();
    const paged = new BlueskyClient({
      credentials: {
        format: "pubkit/bluesky-credentials@1",
        account: {
          did: "did:plc:testaccount0000000000001",
          handle: "alice.bsky.social",
          pdsEndpoint: "https://shard01.us-west.host.bsky.network",
        },
      },
      now: () => Date.parse("2026-12-08T12:00:00Z"),
      fetch: async (input) => {
        const cursor = new URL(String(input)).searchParams.get("cursor");
        if (!cursor) {
          return new Response(
            JSON.stringify({
              records: [
                {
                  uri: "at://did:plc:testaccount0000000000001/app.bsky.feed.post/rk1",
                  cid: "cid1",
                  value: { $type: "app.bsky.feed.post", text: "one", createdAt: "2026-12-07T03:00:00.000Z" },
                },
                {
                  uri: "at://did:plc:testaccount0000000000001/app.bsky.feed.post/rk2",
                  cid: "cid2",
                  value: { $type: "app.bsky.feed.post", text: "two", createdAt: "2026-12-07T02:00:00.000Z" },
                },
              ],
              cursor: "p2",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            records: [
              {
                uri: "at://did:plc:testaccount0000000000001/app.bsky.feed.post/rk3",
                cid: "cid3",
                value: { $type: "app.bsky.feed.post", text: "three", createdAt: "2026-12-07T01:00:00.000Z" },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    const p1 = await paged.listRepoRecords("app.bsky.feed.post", { maxItems: 1 });
    expect(p1.items.map((i) => i.rkey)).toEqual(["rk1", "rk2"]);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toBe("p2");

    const p2 = await paged.listRepoRecords("app.bsky.feed.post", { cursor: p1.nextCursor!, maxItems: 1 });
    expect(p2.items.map((i) => i.rkey)).toEqual(["rk3"]);
    expect(p2.hasMore).toBe(false);

    const wsSync = await paged.sync({ postsDir: path.join(dir, "ws") }, { cursor: "   " });
    expect(wsSync.discovered).toBe(3);
    expect(wsSync.state.newestId).toBe("rk1");
  });
});
