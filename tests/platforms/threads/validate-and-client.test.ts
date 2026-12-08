import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../../src/cli.ts";
import { SESSION_FORMAT, SessionStore, type ThreadsCredentials } from "../../../src/core/index.ts";
import {
  countThreadsTextLength,
  createThreadsClient,
  runThreadsCli,
  stripThreadsOAuthFragment,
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
  it("counts emojis as UTF-8 bytes toward the 500 limit, enforces 5-unique-links and topic_tag rules, and strips #_ OAuth suffix", () => {
    expect(countThreadsTextLength("😀")).toBe(4);
    expect(countThreadsTextLength("🇯🇵")).toBe(8);
    expect(countThreadsTextLength("👨‍👩‍👧‍👦")).toBe(25);
    expect(stripThreadsOAuthFragment("AQB123xyz#_")).toBe("AQB123xyz");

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

    // Poll + media mutual exclusivity
    const badPoll = validateThreadsPost({
      text: "Vote",
      imageUrl: "https://cdn.example.com/a.jpg",
      pollAttachment: { optionA: "Yes", optionB: "No" },
    });
    expect(badPoll.valid).toBe(false);
    expect(badPoll.issues.some((i) => i.code === "threads.poll.mutuallyExclusive")).toBe(true);
  });
});

describe("ThreadsClient publishing, error taxonomy, threads, and disjoint sync", () => {
  it("uses auto_publish_text=true for TEXT, keeps is_made_with_ai parent-only on carousels, and maps literal INVALID_ASPEC_RATIO", async () => {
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

    // 2. Carousel with isMadeWithAi: children MUST NOT receive is_made_with_ai; parent MUST receive it
    const car = await client.post({
      text: "Carousel post",
      isMadeWithAi: true,
      carouselItems: [
        { mediaType: "IMAGE", imageUrl: "https://cdn.example.com/1.jpg", altText: "One" },
        { mediaType: "IMAGE", imageUrl: "https://cdn.example.com/2.jpg", altText: "Two" },
      ],
    });
    expect(car.id).toBe("pub-999");
    const childPosts = requests.filter((r) => r.body.includes("is_carousel_item=true"));
    expect(childPosts).toHaveLength(2);
    for (const c of childPosts) {
      expect(c.body).not.toContain("is_made_with_ai");
    }
    const parentPost = requests.find((r) => r.body.includes("media_type=CAROUSEL"));
    expect(parentPost?.body).toContain("is_made_with_ai=true");
    expect(parentPost?.body).toContain("children=c-2%2Cc-3");

    // 3. Container ERROR with Meta's literal typo `INVALID_ASPEC_RATIO` -> media.processingFailed with errorMessage details
    await expect(
      client.post({ text: "Bad ratio", imageUrl: "https://cdn.example.com/bad.jpg" }),
    ).rejects.toMatchObject({ code: "media.processingFailed", details: { errorMessage: "INVALID_ASPEC_RATIO" } });
  });

  it("proactively refreshes token when >=24h old and within 7 days of expiry, merges disjoint threads+replies+ghost_posts, downloads signed media once with stripped Canonical URL, and returns saves: null", async () => {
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
    const s1 = await client.sync(layout, { includeGhostPosts: true, hydrateMetrics: true });
    expect(refreshedCalls).toBe(1);
    expect(s1.discovered).toBe(3); // threads + replies + ghost_posts merged!
    expect(s1.written).toBe(3);
    expect(s1.mediaDownloaded).toBe(1);
    expect(mediaDownloads).toBe(1);

    // Volatile signed CDN params (oe, oh) must be stripped from Canonical JSON; downloadUrl must not persist
    const meta1 = JSON.parse(readFileSync(path.join(metadataDir, "2026/12/post-1.meta.json"), "utf8"));
    expect(meta1.media[0].canonicalUrl).toBe("https://scontent.cdninstagram.com/v/p1.jpg?foo=keep");
    expect(meta1.media[0].downloadUrl).toBeUndefined();
    expect(meta1.metrics.views).toBe(120);
    expect(meta1.metrics.likes).toBe(9);
    expect(meta1.metrics.saves).toBeNull(); // Explicitly null!

    // 2nd sync with refreshExisting=true: media already on disk -> ZERO media HTTP downloads
    const s2 = await client.sync(layout, { includeGhostPosts: true, refreshExisting: true });
    expect(s2.mediaDownloaded).toBe(0);
    expect(s2.mediaSkipped).toBe(1);
    expect(mediaDownloads).toBe(1);
    expect(JSON.parse(readFileSync(sessionFile, "utf8")).format).toBe(SESSION_FORMAT);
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
});
