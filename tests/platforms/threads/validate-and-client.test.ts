import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../../src/cli.ts";
import { SESSION_FORMAT, SYNC_STATE_FORMAT, SessionStore, writeSyncState, type ThreadsCredentials } from "../../../src/core/index.ts";
import {
  countThreadsTextLength,
  createThreadsClient,
  runThreadsCli,
  validateThreadsPost,
} from "../../../src/platforms/threads/index.ts";

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pubkit-threads-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeCreds(overrides?: Partial<ThreadsCredentials>): ThreadsCredentials {
  return {
    format: "pubkit/threads-credentials@1",
    account: { userId: "th-user-1", username: "nao7sep", ...overrides?.account },
    auth: {
      accessToken: "th-token-initial",
      issuedAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2026-12-31T00:00:00.000Z",
      ...overrides?.auth,
    },
  };
}

describe("Threads validator", () => {
  it("counts emojis as UTF-8 bytes toward the 500 limit, enforces 5-unique-links and topic_tag rules", () => {
    expect(countThreadsTextLength("😀")).toBe(4);
    expect(countThreadsTextLength("🇯🇵")).toBe(8);
    expect(countThreadsTextLength("👨‍👩‍👧‍👦")).toBe(25);
    expect(countThreadsTextLength("©")).toBe(1);

    // 21 family emojis = 525 units > 500
    const emojiOverflow = validateThreadsPost({ text: "👨‍👩‍👧‍👦".repeat(21) });
    expect(emojiOverflow.valid).toBe(false);
    expect(emojiOverflow.issues.some((i) => i.code === "threads.text.maxLength")).toBe(true);

    // 6 unique links exceeds cap of 5
    const sixLinks = validateThreadsPost({
      text: "https://a.com https://b.com https://c.com https://d.com https://e.com https://f.com",
    });
    expect(sixLinks.valid).toBe(false);
    expect(sixLinks.issues.some((i) => i.code === "threads.links.maxUnique")).toBe(true);

    // Repeated links count once (only 2 unique -> OK)
    expect(
      validateThreadsPost({ text: "https://a.com https://a.com https://b.com" }).valid,
    ).toBe(true);

    // topic_tag forbids '.' and '&'
    const badTag = validateThreadsPost({ text: "Hello", topicTag: "Node.js & TS" });
    expect(badTag.valid).toBe(false);
    expect(badTag.issues.some((i) => i.code === "threads.topicTag.forbiddenChar")).toBe(true);
  });
});

describe("ThreadsClient publishing, error taxonomy, threads, and disjoint sync", () => {
  it("uses auto_publish_text=true for TEXT, creates carousels, and maps literal INVALID_ASPEC_RATIO", async () => {
    const requests: Array<{ method: string; url: string; body: string }> = [];
    let containerSeq = 0;

    const client = createThreadsClient({
      credentials: makeCreds(),
      now: () => Date.parse("2026-12-08T12:00:00Z"),
      sleep: async () => {},
      fetch: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? String(init.body) : "";
        requests.push({ method, url, body });

        if (method === "POST" && url.endsWith("/th-user-1/threads")) {
          containerSeq += 1;
          return new Response(JSON.stringify({ id: `c-${containerSeq}` }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "GET" && url.includes("fields=id%2Cstatus%2Cerror_message")) {
          if (url.includes("/c-5?")) {
            return new Response(
              JSON.stringify({ id: "c-5", status: "ERROR", error_message: "INVALID_ASPEC_RATIO" }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ id: "ok", status: "FINISHED" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "POST" && url.endsWith("/th-user-1/threads_publish")) {
          return new Response(JSON.stringify({ id: "pub-999" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("unexpected", { status: 500 });
      },
    });

    // 1. Plain TEXT -> 1-step auto_publish_text=true
    const txt = await client.post({ text: "Quick hello" });
    expect(txt.id).toBe("c-1");
    expect(requests[0]!.body).toContain("auto_publish_text=true");

    // 2. Carousel creates children first then parent
    const car = await client.post({
      text: "Carousel post",
      carouselItems: [
        { mediaType: "IMAGE", imageUrl: "https://cdn.example.com/1.jpg", altText: "One" },
        { mediaType: "IMAGE", imageUrl: "https://cdn.example.com/2.jpg", altText: "Two" },
      ],
    });
    expect(car.id).toBe("pub-999");
    const childPosts = requests.filter((r) => r.body.includes("is_carousel_item=true"));
    expect(childPosts).toHaveLength(2);
    const parentPost = requests.find((r) => r.body.includes("media_type=CAROUSEL"));
    expect(parentPost?.body).toContain("children=c-2%2Cc-3");

    // 3. Container ERROR with Meta's literal typo `INVALID_ASPEC_RATIO` -> media.processingFailed with errorMessage details
    await expect(
      client.post({ text: "Bad ratio", imageUrl: "https://cdn.example.com/bad.jpg" }),
    ).rejects.toMatchObject({ code: "media.processingFailed", details: { errorMessage: "INVALID_ASPEC_RATIO" } });
  });

  it("proactively refreshes token when >=24h old and within 7 days of expiry, merges disjoint threads+replies, downloads signed media once with stripped Canonical URL, and returns saves: null", async () => {
    const dir = makeTmp();
    const postsDir = path.join(dir, "posts");
    const metadataDir = path.join(dir, "meta");
    const imagesDir = path.join(dir, "media/images");
    const sessionFile = path.join(dir, "threads-session.json");
    const nowMs = Date.parse("2026-12-27T12:00:00Z"); // 4 days before expiresAt (2026-12-31)

    let refreshedCalls = 0;
    let mediaDownloads = 0;

    const client = createThreadsClient({
      credentials: makeCreds(),
      now: () => nowMs,
      sessionStore: new SessionStore({ platform: "threads", sessionFile, now: () => nowMs }),
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("/refresh_access_token")) {
          refreshedCalls += 1;
          return new Response(
            JSON.stringify({ access_token: "th-token-refreshed", expires_in: 60 * 86400 }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/th-user-1/threads?")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "post-1",
                  media_type: "IMAGE",
                  media_url: "https://scontent.cdninstagram.com/v/p1.jpg?oe=AAA111&oh=BBB222&foo=keep",
                  text: "Photo post",
                  timestamp: "2026-12-20T09:00:00+0000",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/th-user-1/replies?")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "reply-2",
                  media_type: "TEXT_POST",
                  text: "My reply",
                  is_reply: true,
                  is_reply_owned_by_me: true,
                  timestamp: "2026-12-21T10:00:00+0000",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/th-user-1/ghost_posts?")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "ghost-3",
                  media_type: "TEXT_POST",
                  text: "Ephemeral ghost",
                  timestamp: "2026-12-27T08:00:00+0000",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/insights?")) {
          return new Response(
            JSON.stringify({
              data: [
                { name: "views", values: [{ value: 120 }] },
                { name: "likes", values: [{ value: 9 }] },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.startsWith("https://scontent.cdninstagram.com/")) {
          mediaDownloads += 1;
          return new Response(Buffer.from("JPEG-BYTES"), {
            status: 200,
            headers: { "Content-Type": "image/jpeg" },
          });
        }
        return new Response("unexpected: " + url, { status: 500 });
      },
    });

    const layout = { postsDir, metadataDir, imagesDir };
    const s1 = await client.sync(layout, { hydrateMetrics: true });
    expect(refreshedCalls).toBe(1);
    expect(s1.discovered).toBe(2); // threads + replies merged!
    expect(s1.written).toBe(2);
    expect(s1.mediaDownloaded).toBe(1);
    expect(mediaDownloads).toBe(1);

    // Volatile signed CDN params (oe, oh) must be stripped from Canonical JSON; downloadUrl must not persist
    const meta1 = JSON.parse(readFileSync(path.join(metadataDir, "2026/12/post-1.json"), "utf8"));
    expect(meta1.media[0].canonicalUrl).toBe("https://scontent.cdninstagram.com/v/p1.jpg?foo=keep");
    expect(meta1.media[0].downloadUrl).toBeUndefined();
    expect(meta1.metrics.views).toBe(120);
    expect(meta1.metrics.likes).toBe(9);
    expect(meta1.metrics.saves).toBeNull(); // Explicitly null!

    // 2nd sync with refreshExisting=true: media already on disk -> ZERO media HTTP downloads
    const s2 = await client.sync(layout, { refreshExisting: true });
    expect(s2.mediaDownloaded).toBe(0);
    expect(s2.mediaSkipped).toBe(1);
    expect(mediaDownloads).toBe(1);
    expect(JSON.parse(readFileSync(sessionFile, "utf8")).format).toBe(SESSION_FORMAT);

    // delete rejects empty, reserved "me", and traversal IDs before hitting the network.
    await expect(client.delete("")).rejects.toMatchObject({ code: "args.invalid" });
    await expect(client.delete("me")).rejects.toMatchObject({ code: "args.invalid" });
    await expect(client.delete("../123")).rejects.toMatchObject({ code: "args.invalid" });
  });

  it("rejects removed/unsupported post and carousel fields and publishes self-reply threads cleanly", async () => {
    const badPost = validateThreadsPost({
      text: "Hello",
      isGhostPost: true,
      pollAttachment: { optionA: "A", optionB: "B" },
    } as never);
    expect(badPost.valid).toBe(false);
    expect(badPost.issues.filter((i) => i.code === "threads.input.unsupportedField")).toHaveLength(2);

    const badCarousel = validateThreadsPost({
      mediaType: "CAROUSEL",
      carouselItems: [
        { mediaType: "IMAGE", imageUrl: "https://cdn.example.com/1.jpg", isSpoilerMedia: true } as never,
        { mediaType: "IMAGE", imageUrl: "https://cdn.example.com/2.jpg" },
      ],
    });
    expect(badCarousel.valid).toBe(false);
    expect(badCarousel.issues.some((i) => i.code === "threads.input.unsupportedField" && i.field === "carouselItems[0].isSpoilerMedia")).toBe(true);

    const calls: Array<{ url: string; body: string }> = [];
    let counter = 0;
    let publishCounter = 0;
    const client = createThreadsClient({
      credentials: makeCreds(),
      now: () => Date.parse("2026-12-08T12:00:00Z"),
      sleep: async () => {},
      fetch: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? init.body : "";
        calls.push({ url, body });
        if (method === "POST" && url.endsWith("/th-user-1/threads")) {
          counter += 1;
          return new Response(JSON.stringify({ id: `th-${counter}` }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "GET" && url.includes("status")) {
          return new Response(JSON.stringify({ status: "FINISHED" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "POST" && url.endsWith("/th-user-1/threads_publish")) {
          publishCounter += 1;
          return new Response(JSON.stringify({ id: `th-pub-${publishCounter}` }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("unexpected: " + url, { status: 500 });
      },
    });
    expect(client.validateThread([{ text: "1/3" }, { text: "2/3" }, { text: "3/3" }]).valid).toBe(true);
    expect(client.validateThread([{ text: "1/2" }, null as never]).valid).toBe(false);
    const receipt = await client.thread([{ text: "1/3 Root" }, { text: "2/3 Mid" }, { text: "3/3 Tail" }]);
    expect(receipt.ok).toBe(true);
    expect(receipt.completed).toHaveLength(3);
    const createBodies = calls.filter((c) => c.url.endsWith("/th-user-1/threads")).map((c) => c.body);
    expect(createBodies[1]).toContain("reply_to_id=th-1");
    expect(createBodies[2]).toContain("reply_to_id=th-pub-1");
  });

  it("wires `pubkit threads validate` cleanly via CLI", async () => {
    const out: string[] = [];
    const code = await runCli(["threads", "validate", "--text", "Hello 😀"], { threads: runThreadsCli }, {
      stdout: (s) => out.push(s),
      stderr: () => {},
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(out.join(""));
    expect(parsed.valid).toBe(true);
    expect(parsed.metrics.effectiveLength).toBe(10); // "Hello " (6) + 😀 (4)
  });

  it("supports unlimited fullSync pagination (>50 pages / >2,500 items), per-stream getActivity bounds + cursor resume, and bounded since/until watermark protection", async () => {
    const dir = makeTmp();
    const postsDir = path.join(dir, "full-posts");
    const knownIds = Array.from({ length: 2_520 }, (_, idx) => `th-${String(idx).padStart(4, "0")}`);
    await writeSyncState(path.join(postsDir, "sync-state.json"), {
      format: SYNC_STATE_FORMAT,
      platform: "threads",
      accountId: "th-user-1",
      newestId: null,
      newestCreatedAt: null,
      lastSyncAt: null,
      knownIds,
    });

    const totalThreadPages = 51;
    const perPage = 50;
    const fullClient = createThreadsClient({
      credentials: makeCreds(),
      now: () => Date.parse("2026-12-08T12:00:00Z"),
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/th-user-1/threads")) {
          const pageIdx = Number(url.searchParams.get("after") ?? "0");
          const data = Array.from({ length: perPage }, (_, j) => {
            const globalIdx = pageIdx * perPage + j;
            const sec = String(globalIdx % 60).padStart(2, "0");
            const min = String(Math.floor(globalIdx / 60) % 60).padStart(2, "0");
            const hr = String(Math.floor(globalIdx / 3600) % 24).padStart(2, "0");
            return {
              id: `th-${String(globalIdx).padStart(4, "0")}`,
              media_type: "TEXT_POST",
              text: `T ${globalIdx}`,
              timestamp: `2026-12-01T${hr}:${min}:${sec}+0000`,
            };
          });
          const next = pageIdx + 1 < totalThreadPages ? String(pageIdx + 1) : undefined;
          return new Response(
            JSON.stringify({
              data,
              ...(next ? { paging: { cursors: { after: next }, next: `https://graph.threads.net/next?after=${next}` } } : {}),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.pathname.endsWith("/th-user-1/replies")) {
          const pageIdx = Number(url.searchParams.get("after") ?? "0");
          const data = [
            {
              id: `rp-${pageIdx}`,
              media_type: "TEXT_POST",
              text: `R ${pageIdx}`,
              is_reply: true,
              timestamp: `2026-12-02T00:0${pageIdx}:00+0000`,
            },
          ];
          const next = pageIdx === 0 ? "1" : undefined;
          return new Response(
            JSON.stringify({
              data,
              ...(next ? { paging: { cursors: { after: next }, next: `https://graph.threads.net/next?after=${next}` } } : {}),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("unexpected", { status: 500 });
      },
    });

    const full = await fullClient.sync({ postsDir }, { fullSync: true });
    expect(full.pagesFetched).toBe(53);
    expect(full.discovered).toBe(2_552);
    expect(full.skippedKnown).toBe(2_520);
    expect(full.written).toBe(32);
    expect(full.hasMore).toBe(false);
    expect(full.nextCursor).toBeNull();

    // Per-stream maxPages / maxItems bounds & multi-stream composite cursor resume in getActivity
    const pagedClient = createThreadsClient({
      credentials: makeCreds(),
      now: () => Date.parse("2026-12-08T12:00:00Z"),
      fetch: async (input) => {
        const url = new URL(String(input));
        const after = url.searchParams.get("after");
        if (url.pathname.endsWith("/th-user-1/threads")) {
          if (!after) {
            return new Response(
              JSON.stringify({
                data: [
                  { id: "t1", media_type: "TEXT_POST", text: "t1", timestamp: "2026-12-04T05:00:00+0000" },
                  { id: "t2", media_type: "TEXT_POST", text: "t2", timestamp: "2026-12-04T04:00:00+0000" },
                ],
                paging: { cursors: { after: "tc1" }, next: "https://graph.threads.net/t?after=tc1" },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (after === "tc1") {
            return new Response(
              JSON.stringify({
                data: [
                  { id: "t3", media_type: "TEXT_POST", text: "t3", timestamp: "2026-12-04T03:00:00+0000" },
                  { id: "t4", media_type: "TEXT_POST", text: "t4", timestamp: "2026-12-04T02:00:00+0000" },
                ],
                paging: { cursors: { after: "tc2" }, next: "https://graph.threads.net/t?after=tc2" },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              data: [
                { id: "t5", media_type: "TEXT_POST", text: "t5", timestamp: "2026-12-04T01:00:00+0000" },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.pathname.endsWith("/th-user-1/replies")) {
          if (!after) {
            return new Response(
              JSON.stringify({
                data: [
                  { id: "r1", media_type: "TEXT_POST", text: "r1", timestamp: "2026-12-03T02:00:00+0000" },
                  { id: "r2", media_type: "TEXT_POST", text: "r2", timestamp: "2026-12-03T01:00:00+0000" },
                ],
                paging: { cursors: { after: "rc1" }, next: "https://graph.threads.net/r?after=rc1" },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              data: [
                { id: "r3", media_type: "TEXT_POST", text: "r3", timestamp: "2026-12-03T00:00:00+0000" },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("unexpected", { status: 500 });
      },
    });

    // Step 1: maxPages=1 budgets 1 page PER stream (/threads page 1 + /replies page 1)
    const step1 = await pagedClient.getActivity({ maxPages: 1 });
    expect(step1.pagesFetched).toBe(2);
    expect(step1.items.map((i) => i.id)).toEqual(["t1", "t2", "r1", "r2"]);
    expect(step1.hasMore).toBe(true);
    expect(step1.nextCursor).toBeTypeOf("string");

    // Step 2: maxPages=1 resumes both streams; /replies finishes while /threads still has page 3
    const step2 = await pagedClient.getActivity({ cursor: step1.nextCursor!, maxPages: 1 });
    expect(step2.pagesFetched).toBe(2);
    expect(step2.items.map((i) => i.id)).toEqual(["t3", "t4", "r3"]);
    expect(step2.hasMore).toBe(true);
    expect(step2.nextCursor).toBeTypeOf("string");

    // Step 3: skips completed /replies and finishes /threads page 3
    const step3 = await pagedClient.getActivity({ cursor: step2.nextCursor!, maxPages: 1 });
    expect(step3.pagesFetched).toBe(1);
    expect(step3.items.map((i) => i.id)).toEqual(["t5"]);
    expect(step3.hasMore).toBe(false);
    expect(step3.nextCursor).toBeNull();

    // Never drop tail rows mid-page when an already-fetched page exceeds maxItems:
    // maxItems=1 with 2-row pages keeps both rows per stream and resumes cleanly with zero skipped rows.
    const keepTail1 = await pagedClient.getActivity({ maxItems: 1 });
    expect(keepTail1.items.map((i) => i.id)).toEqual(["t1", "t2", "r1", "r2"]);
    expect(keepTail1.hasMore).toBe(true);
    const keepTail2 = await pagedClient.getActivity({ cursor: keepTail1.nextCursor!, maxItems: 1 });
    expect(keepTail2.items.map((i) => i.id)).toEqual(["t3", "t4", "r3"]);
    expect(keepTail2.hasMore).toBe(true);
    const keepTail3 = await pagedClient.getActivity({ cursor: keepTail2.nextCursor!, maxItems: 1 });
    expect(keepTail3.items.map((i) => i.id)).toEqual(["t5"]);
    expect(keepTail3.hasMore).toBe(false);

    await expect(pagedClient.getActivity({ cursor: "pk1.not-valid!" })).rejects.toMatchObject({ code: "args.invalid" });

    // Bounded historical sync (since/until or cursor) MUST NOT advance watermark past unfetched gap
    const wmPostsDir = path.join(dir, "wm-posts");
    await writeSyncState(path.join(wmPostsDir, "sync-state.json"), {
      format: SYNC_STATE_FORMAT,
      platform: "threads",
      accountId: "th-user-1",
      newestId: "wm-old",
      newestCreatedAt: "2026-12-01T00:00:00.000Z",
      lastSyncAt: "2026-12-01T00:05:00.000Z",
      knownIds: ["wm-old"],
    });

    const wmSince = await pagedClient.sync(
      { postsDir: wmPostsDir },
      { since: "2026-12-03T00:00:00Z", until: "2026-12-05T00:00:00Z" },
    );
    expect(wmSince.written).toBe(8);
    expect(wmSince.hasMore).toBe(false);
    expect(wmSince.state.newestId).toBe("wm-old");
    expect(wmSince.state.newestCreatedAt).toBe("2026-12-01T00:00:00.000Z");

    const wmCursor = await pagedClient.sync({ postsDir: wmPostsDir }, { cursor: step2.nextCursor! });
    expect(wmCursor.state.newestId).toBe("wm-old");
    expect(wmCursor.state.newestCreatedAt).toBe("2026-12-01T00:00:00.000Z");
  });

  it("does not starve /replies on default sync when account has >= 250 top-level posts, and rejects 2-token cursor cycles", async () => {
    const dir = makeTmp();
    const postsDir = path.join(dir, "default-sync");
    const busyClient = createThreadsClient({
      credentials: makeCreds(),
      now: () => Date.parse("2026-12-08T12:00:00Z"),
      fetch: async (input) => {
        const url = new URL(String(input));
        const after = url.searchParams.get("after");
        if (url.pathname.endsWith("/th-user-1/threads")) {
          const pageIdx = Number(after ?? "0");
          const perPage = 50;
          const totalPages = 6; // 300 top-level posts (> 250 default cap)
          const data = Array.from({ length: perPage }, (_, j) => {
            const idx = pageIdx * perPage + j;
            const sec = String(idx % 60).padStart(2, "0");
            const min = String(Math.floor(idx / 60) % 60).padStart(2, "0");
            return {
              id: `top-${String(idx).padStart(3, "0")}`,
              media_type: "TEXT_POST",
              text: `Top ${idx}`,
              timestamp: `2026-12-05T00:${min}:${sec}+0000`,
            };
          });
          const next = pageIdx + 1 < totalPages ? String(pageIdx + 1) : undefined;
          return new Response(
            JSON.stringify({
              data,
              ...(next ? { paging: { cursors: { after: next }, next: `https://graph.threads.net/t?after=${next}` } } : {}),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.pathname.endsWith("/th-user-1/replies")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "reply-recent-1",
                  media_type: "TEXT_POST",
                  text: "Recent reply",
                  is_reply: true,
                  timestamp: "2026-12-07T10:00:00+0000",
                },
                {
                  id: "reply-recent-2",
                  media_type: "TEXT_POST",
                  text: "Another reply",
                  is_reply: true,
                  timestamp: "2026-12-07T09:00:00+0000",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("unexpected", { status: 500 });
      },
    });

    // Default sync hits the 250-item/5-page /threads cap, yet STILL fetches /replies via its own stream budget.
    const defaultSync = await busyClient.sync({ postsDir });
    expect(defaultSync.discovered).toBe(252);
    expect(defaultSync.hasMore).toBe(true);
    expect(defaultSync.state.knownIds).toContain("reply-recent-1");
    expect(defaultSync.state.knownIds).toContain("reply-recent-2");

    // 2-token pagination cycle (A -> B -> A) must throw api.http instead of looping or advancing watermark.
    const cycleClient = createThreadsClient({
      credentials: makeCreds(),
      now: () => Date.parse("2026-12-08T12:00:00Z"),
      fetch: async (input) => {
        const url = new URL(String(input));
        const after = url.searchParams.get("after");
        if (url.pathname.endsWith("/th-user-1/threads")) {
          const next = !after ? "cur-A" : after === "cur-A" ? "cur-B" : "cur-A";
          return new Response(
            JSON.stringify({
              data: [{ id: `cy-${after ?? "0"}`, media_type: "TEXT_POST", text: "x", timestamp: "2026-12-07T00:00:00+0000" }],
              paging: { cursors: { after: next }, next: `https://graph.threads.net/t?after=${next}` },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      },
    });
    await expect(cycleClient.getActivity({ maxPages: 5, includeReplies: false })).rejects.toMatchObject({
      code: "api.http",
    });
  });
});
