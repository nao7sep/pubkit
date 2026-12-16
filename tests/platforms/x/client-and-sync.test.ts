import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_EXIT_CODES, isPubKitError, type XCredentials } from "../../../src/core/index.ts";
import { runCli } from "../../../src/cli.ts";
import { createXClient } from "../../../src/platforms/x/index.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pubkit-x-client-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const SAMPLE_CREDS: XCredentials = {
  format: "pubkit/x-credentials@1",
  account: { username: "alice", userId: "1001" },
  oauth1: {
    consumerKey: "ck-1234",
    consumerSecret: "cs-5678",
    accessToken: "at-9012",
    accessTokenSecret: "as-3456",
  },
};

describe("XClient publishing, threads, and entity decoding", () => {
  it("uploads image + alt text via v2 endpoints and decodes code-point entities before HTML unescaping", async () => {
    const dir = await makeTempDir();
    const imgFile = path.join(dir, "chart.png");
    await sharp({ create: { width: 32, height: 24, channels: 3, background: { r: 30, g: 120, b: 210 } } })
      .png()
      .toFile(imgFile);

    const calls: Array<{ method: string; url: string }> = [];
    const client = createXClient({
      credentials: SAMPLE_CREDS,
      sleep: async () => {},
      fetch: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        calls.push({ method, url });

        if (url.endsWith("/2/media/upload")) {
          return new Response(
            JSON.stringify({ data: { id: "9001", media_key: "3_9001", expires_after_secs: 86400 } }),
            { status: 200 },
          );
        }
        if (url.endsWith("/2/media/metadata")) {
          return new Response(JSON.stringify({ data: { id: "9001" } }), { status: 200 });
        }
        if (url.endsWith("/2/tweets") && method === "POST") {
          return new Response(
            JSON.stringify({
              data: {
                id: "5001",
                text: "A &amp; B / 🧪🚀👨‍💻 https://t.co/abc123",
              },
            }),
            { status: 201 },
          );
        }
        if (url.includes("/2/tweets?ids=5001")) {
          const rawText = "A &amp; B &lt; C &gt; D / 🧪🚀👨‍💻 https://t.co/abc123";
          const start = Array.from("A &amp; B &lt; C &gt; D / 🧪🚀👨‍💻 ").length;
          const end = start + "https://t.co/abc123".length;
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "5001",
                  created_at: "2026-12-08T02:00:00.000Z",
                  text: rawText,
                  entities: {
                    urls: [{ start, end, url: "https://t.co/abc123", display_url: "pic.x.com/abc123" }],
                  },
                  public_metrics: {
                    retweet_count: 0,
                    reply_count: 0,
                    like_count: 1,
                    quote_count: 0,
                    bookmark_count: 0,
                    impression_count: 4,
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 404 });
      },
    });

    const created = await client.post({
      text: "A & B / 🧪🚀👨‍💻",
      media: [{ path: imgFile, altText: "Chart alt text" }],
    });
    expect(created.id).toBe("5001");
    expect(created.text).toBe("A & B / 🧪🚀👨‍💻 https://t.co/abc123");
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.x.com/2/media/upload",
      "https://api.x.com/2/media/metadata",
      "https://api.x.com/2/tweets",
    ]);

    const fetched = await client.getTweets(["5001"]);
    expect(fetched.items[0]?.text).toBe("A & B < C > D / 🧪🚀👨‍💻 https://t.co/abc123");
    expect(fetched.items[0]?.urls?.[0]?.slice).toBe("https://t.co/abc123");
    expect(fetched.items[0]?.publicMetrics?.likeCount).toBe(1);
  });

  it("pre-validates entire thread before posting item 0 and returns partial receipt on mid-thread failure", async () => {
    let postAttempts = 0;
    const client = createXClient({
      credentials: SAMPLE_CREDS,
      sleep: async () => {},
      fetch: async () => {
        postAttempts += 1;
        if (postAttempts === 1) {
          return new Response(JSON.stringify({ data: { id: "7001", text: "Post 1" } }), { status: 201 });
        }
        return new Response(JSON.stringify({ detail: "Too Many Requests" }), {
          status: 429,
          headers: { "retry-after": "60" },
        });
      },
    });

    // Item 1 invalid -> must fail before item 0 is ever sent!
    await expect(
      client.thread([{ text: "Valid 1" }, { text: "あ".repeat(141) }]),
    ).rejects.toSatisfy((err: unknown) => isPubKitError(err) && err.code === "validation.failed");
    expect(postAttempts).toBe(0);

    // Valid items, server fails on item 1 -> must return partial receipt preserving item 0 ID!
    const receipt = await client.thread([{ text: "Post 1" }, { text: "Post 2" }]);
    expect(receipt.ok).toBe(false);
    expect(receipt.partial).toBe(true);
    expect(receipt.failedIndex).toBe(1);
    expect(receipt.completed).toHaveLength(1);
    expect(receipt.completed[0]?.result.id).toBe("7001");
    expect(receipt.error?.code).toBe("api.rateLimited");
  });
});

describe("XClient sync, StorageLayout, media dedup, and CLI", () => {
  it("syncs oldest-to-newest with selective media download, skips existing media, and refreshes metrics idempotently", async () => {
    const dir = await makeTempDir();
    const postsDir = path.join(dir, "posts");
    const metadataDir = path.join(dir, "meta");
    const imagesDir = path.join(dir, "images");

    let mediaDownloads = 0;
    let likeCount = 0;

    const client = createXClient({
      credentials: SAMPLE_CREDS,
      now: () => Date.parse("2026-12-08T12:00:00.000Z"),
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("/2/users/1001/tweets")) {
          // Return newest-first with 1 media tweet + 1 text-only reply
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "2002",
                  created_at: "2026-12-08T02:05:00.000Z",
                  text: "Reply 2",
                  referenced_tweets: [{ type: "replied_to", id: "2001" }],
                  public_metrics: { retweet_count: 0, reply_count: 0, like_count: likeCount, quote_count: 0, bookmark_count: 0, impression_count: 1 },
                },
                {
                  id: "2001",
                  created_at: "2026-12-08T02:00:00.000Z",
                  text: "Root 1",
                  attachments: { media_keys: ["3_999"] },
                  public_metrics: { retweet_count: 0, reply_count: 1, like_count: likeCount, quote_count: 0, bookmark_count: 0, impression_count: 2 },
                },
              ],
              meta: { newest_id: "2002", result_count: 2 },
            }),
            { status: 200 },
          );
        }
        if (url.includes("/2/tweets?ids=2001") && url.includes("attachments.media_keys")) {
          return new Response(
            JSON.stringify({
              data: [{ id: "2001", created_at: "2026-12-08T02:00:00.000Z", text: "Root 1", attachments: { media_keys: ["3_999"] } }],
              includes: {
                media: [{ media_key: "3_999", type: "photo", url: "https://pbs.twimg.com/media/abc.jpg", alt_text: "Alt" }],
              },
            }),
            { status: 200 },
          );
        }
        if (url === "https://pbs.twimg.com/media/abc.jpg?name=orig") {
          mediaDownloads += 1;
          return new Response(Buffer.from("jpeg-binary-data"), {
            status: 200,
            headers: { "content-type": "image/jpeg" },
          });
        }
        if (url.includes("/2/tweets?ids=")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "2001",
                  created_at: "2026-12-08T02:00:00.000Z",
                  text: "Root 1",
                  public_metrics: { retweet_count: 0, reply_count: 1, like_count: likeCount, quote_count: 0, bookmark_count: 0, impression_count: 2 },
                },
                {
                  id: "2002",
                  created_at: "2026-12-08T02:05:00.000Z",
                  text: "Reply 2",
                  public_metrics: { retweet_count: 0, reply_count: 0, like_count: likeCount, quote_count: 0, bookmark_count: 0, impression_count: 1 },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 404 });
      },
    });

    const storage = { postsDir, metadataDir, imagesDir };
    const r1 = await client.sync(storage, { downloadMedia: true });
    expect(r1.written).toBe(2);
    expect(r1.mediaDownloaded).toBe(1);
    expect(mediaDownloads).toBe(1);
    expect(r1.state.newestId).toBe("2002");

    const post1Path = path.join(postsDir, "2026", "12", "2001.json");
    const meta1Path = path.join(metadataDir, "2026", "12", "2001.json");
    const img1Path = path.join(imagesDir, "2026", "12", "2001-3_999.jpg");
    expect(await readFile(img1Path)).toEqual(Buffer.from("jpeg-binary-data"));

    // Post file stays clean without volatile metrics when metadataDir is configured!
    const post1Json = JSON.parse(await readFile(post1Path, "utf8")) as Record<string, unknown>;
    expect("publicMetrics" in post1Json).toBe(false);
    const post1MtimeBefore = (await stat(post1Path)).mtimeMs;

    // Re-sync with refreshExisting skips re-downloading immutable image!
    const r2 = await client.sync(storage, { refreshExisting: true, downloadMedia: true });
    expect(r2.mediaDownloaded).toBe(0);
    expect(r2.mediaSkipped).toBe(1);
    expect(mediaDownloads).toBe(1);

    // Refresh metrics when nothing changed -> 0 updates
    const m1 = await client.refreshMetrics(storage);
    expect(m1.updated).toBe(0);
    expect(m1.unchanged).toBe(2);

    // Manual like occurs -> ONLY meta file updates, post content file untouched!
    likeCount = 1;
    const m2 = await client.refreshMetrics(storage);
    expect(m2.updated).toBe(2);
    expect((await stat(post1Path)).mtimeMs).toBe(post1MtimeBefore);
    const meta1After = JSON.parse(await readFile(meta1Path, "utf8")) as { publicMetrics: { likeCount: number } };
    expect(meta1After.publicMetrics.likeCount).toBe(1);
  });

  it("runs `pubkit x validate` through the real CLI router", async () => {
    let stdout = "";
    const code = await runCli(["x", "validate", "--text", "テスト投稿", "--compact"], undefined, {
      stdout: (s) => {
        stdout += s;
      },
      stderr: () => {},
    });
    expect(code).toBe(CLI_EXIT_CODES.SUCCESS);
    const parsed = JSON.parse(stdout) as { valid: boolean; metrics: { weightedLength: number } };
    expect(parsed.valid).toBe(true);
    expect(parsed.metrics.weightedLength).toBe(10);
  });

  it("returns CLI_EXIT_CODES.PARTIAL_FAILURE when `x refresh-metrics` encounters missing tweets or partial API errors", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "x-creds.json");
    const postsDir = path.join(dir, "posts");
    await writeFile(credsPath, JSON.stringify(SAMPLE_CREDS));

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          data: [],
          errors: [{ resource_id: "999999", title: "Not Found Error", detail: "Could not find tweet" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;

    try {
      const out: string[] = [];
      const code = await runCli(
        ["x", "refresh-metrics", "999999", "--credentials", credsPath, "--posts-dir", postsDir],
        undefined,
        { stdout: (s) => out.push(s), stderr: () => {} },
      );
      expect(code).toBe(CLI_EXIT_CODES.PARTIAL_FAILURE);
      const parsed = JSON.parse(out.join(""));
      expect(parsed.notFoundIds).toEqual(["999999"]);
      expect(parsed.errors).toHaveLength(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
