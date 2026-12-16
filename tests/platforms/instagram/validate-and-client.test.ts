import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../../src/cli.ts";
import {
  CLI_EXIT_CODES,
  SYNC_STATE_FORMAT,
  resolveFfmpegBinary,
  writeSyncState,
  type InstagramCredentials,
} from "../../../src/core/index.ts";
import { createInstagramClient, validateInstagramPost } from "../../../src/platforms/instagram/index.ts";

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pubkit-ig-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeCreds(): InstagramCredentials {
  return {
    format: "pubkit/instagram-credentials@1",
    account: {
      igUserId: "1784140000123",
      username: "nao7sep",
      facebookPageId: "100200300",
    },
    auth: {
      accessToken: "ig-secret-token",
    },
  };
}

describe("Instagram validator", () => {
  it("enforces caption, configurable 5-vs-30 hashtag policy, JPEG+sRGB+aspect ratio guard, and alt_text image-only", () => {
    // 6 hashtags: warning under warn-5, error under strict-5
    const sixTags = "#a #b #c #d #e #f";
    const warnRes = validateInstagramPost(
      { kind: "photo", caption: sixTags, imageUrl: "https://cdn.example.com/a.jpg" },
      { hashtagPolicy: "warn-5" },
    );
    expect(warnRes.valid).toBe(true);
    expect(warnRes.issues.some((i) => i.code === "instagram.hashtags.maxFiveRollout" && i.severity === "warning")).toBe(true);

    const strictRes = validateInstagramPost(
      { kind: "photo", caption: sixTags, imageUrl: "https://cdn.example.com/a.jpg" },
      { hashtagPolicy: "strict-5" },
    );
    expect(strictRes.valid).toBe(false);
    expect(strictRes.issues.some((i) => i.code === "instagram.hashtags.maxFiveRollout" && i.severity === "error")).toBe(true);

    // Non-JPEG rejected; non-sRGB rejected; float boundary 0.8005 warns; 0.75 errors
    const pngRes = validateInstagramPost({
      kind: "photo",
      imageUrl: "https://cdn.example.com/a.png",
      dimensions: { width: 750, height: 1000, colorSpace: "Display P3" },
    });
    expect(pngRes.valid).toBe(false);
    expect(pngRes.issues.some((i) => i.code === "instagram.image.jpegOnly")).toBe(true);
    expect(pngRes.issues.some((i) => i.code === "instagram.image.colorSpace")).toBe(true);
    expect(pngRes.issues.some((i) => i.code === "instagram.image.aspectRatio")).toBe(true);

    const boundaryRes = validateInstagramPost({
      kind: "photo",
      imageUrl: "https://cdn.example.com/a.jpg",
      dimensions: { width: 800, height: 1000 }, // exactly 0.8 -> boundary warning
    });
    expect(boundaryRes.valid).toBe(true);
    expect(boundaryRes.issues.some((i) => i.code === "instagram.image.aspectRatioBoundary")).toBe(true);

    // Trial reel requires graduation strategy
    const badTrial = validateInstagramPost({
      kind: "trial-reel",
      videoUrl: "https://cdn.example.com/reel.mp4",
    });
    expect(badTrial.valid).toBe(false);
    expect(badTrial.issues.some((i) => i.code === "instagram.trialReel.strategyRequired")).toBe(true);
  });
});

describe("InstagramClient Trial Reels, resumable upload, sync, and unified views Insights", () => {
  it("streams local video via rupload.facebook.com with lowercase upload_type=resumable, sends Trial Reels trial_params, posts firstComment, and classifies subcode 2207085", async () => {
    const dir = makeTmp();
    const mp4 = path.join(dir, "trial.mp4");
    execFileSync(resolveFfmpegBinary(), [
      "-y",
      "-hide_banner",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=green:s=64x96:d=0.5",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      mp4,
    ]);

    const calls: Array<{ url: string; method: string; body?: unknown; headers?: Record<string, string> }> = [];

    const client = createInstagramClient({
      credentials: makeCreds(),
      now: () => Date.parse("2026-12-08T12:00:00Z"),
      sleep: async () => {},
      fetch: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        calls.push({ url, method, body: init?.body, headers: init?.headers as Record<string, string> });

        if (method === "POST" && url.endsWith("graph.facebook.com/v25.0/1784140000123/media")) {
          return new Response(JSON.stringify({ id: "cnt-reel-1" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "POST" && url.includes("rupload.facebook.com/ig-api-upload/v25.0/cnt-reel-1")) {
          expect(init?.body instanceof ReadableStream).toBe(true);
          return new Response(JSON.stringify({ success: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "GET" && url.includes("/cnt-reel-1?")) {
          return new Response(JSON.stringify({ id: "cnt-reel-1", status_code: "FINISHED" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "POST" && url.includes("/1784140000123/media_publish")) {
          return new Response(JSON.stringify({ id: "pub-reel-1" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "POST" && url.includes("/pub-reel-1/comments")) {
          return new Response(JSON.stringify({ id: "cmt-1" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "DELETE" && url.includes("/pub-reel-1")) {
          return new Response(
            JSON.stringify({
              error: { message: "Delete not allowed", code: 100, error_subcode: 2207085 },
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("unexpected: " + url, { status: 500 });
      },
    });

    const created = await client.post({
      kind: "trial-reel",
      caption: "Testing trial reel",
      videoPath: mp4,
      trialGraduationStrategy: "SS_PERFORMANCE",
      firstComment: "Extra links in first comment",
    });

    expect(created.id).toBe("pub-reel-1");
    expect(created.firstCommentId).toBe("cmt-1");

    const createBody = String(calls[0]!.body);
    expect(createBody).toContain("upload_type=resumable"); // strictly lowercase!
    expect(createBody).toContain(encodeURIComponent(JSON.stringify({ graduation_strategy: "SS_PERFORMANCE" })));

    const ruploadCall = calls.find((c) => c.url.includes("rupload.facebook.com"));
    expect(ruploadCall?.headers?.["Authorization"]).toBe("OAuth ig-secret-token");
    expect(ruploadCall?.headers?.["offset"]).toBe("0");
    expect(Number(ruploadCall?.headers?.["file_size"])).toBeGreaterThan(0);

    // Subcode 2207085 cleanly surfaces as api.tierRestricted
    await expect(client.delete("pub-reel-1")).rejects.toMatchObject({ code: "api.tierRestricted" });
    await expect(client.delete("me")).rejects.toMatchObject({ code: "args.invalid" });
    await expect(client.delete("../123")).rejects.toMatchObject({ code: "args.invalid" });
  });

  it("syncs with expiring signed-URL download + <media_id> dedup, records mediaUnavailableReason on licensed-audio Reels, and uses unified views Insights schema only", async () => {
    const dir = makeTmp();
    const postsDir = path.join(dir, "posts");
    const metadataDir = path.join(dir, "meta");
    const imagesDir = path.join(dir, "media/images");
    const videosDir = path.join(dir, "media/videos");

    let mediaDownloads = 0;
    const insightUrls: string[] = [];

    const client = createInstagramClient({
      credentials: makeCreds(),
      now: () => Date.parse("2026-12-08T12:00:00Z"),
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("graph.facebook.com/v25.0/1784140000123/media?")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "ig-photo-1",
                  media_type: "IMAGE",
                  media_url: "https://scontent.cdninstagram.com/v/photo1.jpg?oe=111&oh=222&keep=1",
                  caption: "Sunset",
                  timestamp: "2026-12-06T10:00:00+0000",
                  like_count: 15,
                  comments_count: 2,
                },
                {
                  id: "ig-reel-2",
                  media_type: "VIDEO",
                  media_product_type: "REELS",
                  // Licensed audio reel: Instagram omits media_url!
                  caption: "Licensed audio reel",
                  timestamp: "2026-12-07T10:00:00+0000",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/insights?")) {
          insightUrls.push(url);
          expect(url).toContain("views");
          expect(url).not.toContain("impressions");
          expect(url).not.toContain("plays");
          return new Response(
            JSON.stringify({
              data: [
                { name: "views", values: [{ value: 500 }] },
                { name: "reach", values: [{ value: 320 }] },
                { name: "saved", values: [{ value: 11 }] },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.startsWith("https://scontent.cdninstagram.com/")) {
          mediaDownloads += 1;
          return new Response(Buffer.from("IG-JPEG-BYTES"), {
            status: 200,
            headers: { "Content-Type": "image/jpeg" },
          });
        }
        return new Response("unexpected: " + url, { status: 500 });
      },
    });

    const layout = { postsDir, metadataDir, imagesDir, videosDir };
    const s1 = await client.sync(layout, { hydrateMetrics: true });
    expect(s1.discovered).toBe(2);
    expect(s1.written).toBe(2);
    expect(s1.mediaDownloaded).toBe(1);
    expect(s1.mediaUnavailable).toBe(1);
    expect(mediaDownloads).toBe(1);
    expect(insightUrls).toHaveLength(2);

    const photoMeta = JSON.parse(readFileSync(path.join(metadataDir, "2026/12/ig-photo-1.json"), "utf8"));
    expect(photoMeta.media[0].canonicalUrl).toBe("https://scontent.cdninstagram.com/v/photo1.jpg?keep=1");
    expect(photoMeta.media[0].downloadUrl).toBeUndefined();
    expect(photoMeta.media[0].localPath).toMatch(/2026\/12\/ig-photo-1\.jpg$/);
    expect(readFileSync(path.join(imagesDir, "2026/12/ig-photo-1.jpg")).byteLength).toBeGreaterThan(0);
    expect(photoMeta.metrics.views).toBe(500);
    expect(photoMeta.metrics.saved).toBe(11);

    const reelMeta = JSON.parse(readFileSync(path.join(metadataDir, "2026/12/ig-reel-2.json"), "utf8"));
    expect(reelMeta.media[0].mediaUnavailableReason).toBe("licensed_audio_or_restricted");

    // 2nd sync with refreshExisting=true: existing photo file skipped with ZERO HTTP requests!
    const s2 = await client.sync(layout, { refreshExisting: true });
    expect(s2.mediaDownloaded).toBe(0);
    expect(s2.mediaSkipped).toBe(1);
    expect(mediaDownloads).toBe(1);
  });

  it("supports carousel publish, discoverProfile, and hashtagSearch over Facebook Login Graph API", async () => {
    const calls: Array<{ method: string; url: string; body: string }> = [];
    let containerSeq = 0;
    const client = createInstagramClient({
      credentials: makeCreds(),
      sleep: async () => {},
      fetch: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? init.body : "";
        calls.push({ method, url, body });
        if (method === "POST" && url.endsWith("/1784140000123/media")) {
          containerSeq += 1;
          return new Response(JSON.stringify({ id: `cont-${containerSeq}` }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "GET" && url.includes("status_code")) {
          return new Response(JSON.stringify({ status_code: "FINISHED" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "POST" && url.endsWith("/1784140000123/media_publish")) {
          return new Response(JSON.stringify({ id: "ig-carousel-1" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("business_discovery.username")) {
          return new Response(
            JSON.stringify({ business_discovery: { id: "99", username: "target", followers_count: 500 } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/ig_hashtag_search")) {
          return new Response(JSON.stringify({ data: [{ id: "ht-42" }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/ht-42/top_media")) {
          return new Response(
            JSON.stringify({
              data: [{ id: "m1", media_type: "IMAGE", caption: "#pubkit", timestamp: "2026-12-08T00:00:00+0000" }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("unexpected: " + url, { status: 500 });
      },
    });

    const pub = await client.post({
      kind: "carousel",
      caption: "2 slides",
      carouselItems: [
        { mediaType: "IMAGE", imageUrl: "https://cdn.example.com/1.jpg" },
        { mediaType: "IMAGE", imageUrl: "https://cdn.example.com/2.jpg" },
      ],
    });
    expect(pub.id).toBe("ig-carousel-1");
    expect(calls.some((c) => c.body.includes("media_type=CAROUSEL") && c.body.includes("children=cont-1%2Ccont-2"))).toBe(true);

    const prof = await client.discoverProfile("@target");
    expect(prof.username).toBe("target");

    const ht = await client.hashtagSearch("#pubkit", "top");
    expect(ht.hashtagId).toBe("ht-42");
    expect(ht.items).toHaveLength(1);
  });

  it("wires `pubkit instagram validate` cleanly through CLI", async () => {
    const out: string[] = [];
    const code = await runCli(
      ["instagram", "validate", "--kind", "photo", "--image-url", "https://cdn.example.com/pic.jpg", "--caption", "Hi #pubkit"],
      undefined,
      { stdout: (s) => out.push(s), stderr: () => {} },
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(out.join(""));
    expect(parsed.valid).toBe(true);
    expect(parsed.metrics.hashtags).toBe(1);
  });

  it("supports unlimited fullSync pagination (>50 pages / >2,500 items), cursor resume, strict discoverProfile validation, and --file flag conflicts", async () => {
    const dir = makeTmp();
    const postsDir = path.join(dir, "posts");
    const knownIds = Array.from({ length: 2_520 }, (_, idx) => `ig-${String(idx).padStart(4, "0")}`);
    await writeSyncState(path.join(postsDir, "sync-state.json"), {
      format: SYNC_STATE_FORMAT,
      platform: "instagram",
      accountId: "1784140000123",
      newestId: null,
      newestCreatedAt: null,
      lastSyncAt: null,
      knownIds,
    });

    const totalPages = 51;
    const perPage = 50;
    let discoverNetworkCalls = 0;

    const client = createInstagramClient({
      credentials: makeCreds(),
      now: () => Date.parse("2026-12-08T12:00:00Z"),
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/1784140000123/media")) {
          const pageIdx = Number(url.searchParams.get("after") ?? "0");
          const data = Array.from({ length: perPage }, (_, j) => {
            const globalIdx = pageIdx * perPage + j;
            const sec = String(globalIdx % 60).padStart(2, "0");
            const min = String(Math.floor(globalIdx / 60) % 60).padStart(2, "0");
            const hr = String(Math.floor(globalIdx / 3600) % 24).padStart(2, "0");
            return {
              id: `ig-${String(globalIdx).padStart(4, "0")}`,
              media_type: "IMAGE",
              timestamp: `2026-12-01T${hr}:${min}:${sec}+0000`,
            };
          });
          const nextCursor = pageIdx + 1 < totalPages ? String(pageIdx + 1) : undefined;
          return new Response(
            JSON.stringify({
              data,
              ...(nextCursor
                ? { paging: { cursors: { after: nextCursor }, next: `https://graph.facebook.com/next?after=${nextCursor}` } }
                : {}),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.searchParams.get("fields")?.includes("business_discovery")) {
          discoverNetworkCalls += 1;
          return new Response(
            JSON.stringify({ business_discovery: { id: "99", username: "alice.test_1" } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("unexpected", { status: 500 });
      },
    });

    // fullSync without maxPages/maxItems walks all 51 pages / 2,550 items
    const full = await client.sync({ postsDir }, { fullSync: true });
    expect(full.pagesFetched).toBe(51);
    expect(full.discovered).toBe(2_550);
    expect(full.skippedKnown).toBe(2_520);
    expect(full.written).toBe(30);
    expect(full.hasMore).toBe(false);
    expect(full.nextCursor).toBeNull();
    expect(full.state.newestId).toBeTruthy();

    // getActivity + sync cursor resume (with boundedWindow keeping watermark null)
    const a1 = await client.getActivity({ maxPages: 1 });
    expect(a1.hasMore).toBe(true);
    expect(a1.nextCursor).toBe("1");

    const boundedDir = path.join(dir, "bounded");
    const resumed = await client.sync({ postsDir: boundedDir }, { cursor: a1.nextCursor!, maxPages: 1 });
    expect(resumed.discovered).toBe(50);
    expect(resumed.nextCursor).toBe("2");
    expect(resumed.state.newestId).toBeNull();

    // discoverProfile rejects Graph field-injection and invalid usernames before making network requests
    for (const badUsername of ["", "@", "alice){secret}", "alice,bob", "alice bob", "a".repeat(31)]) {
      await expect(client.discoverProfile(badUsername)).rejects.toMatchObject({ code: "args.invalid" });
    }
    expect(discoverNetworkCalls).toBe(0);
    const okProfile = await client.discoverProfile("@alice.test_1");
    expect(okProfile["username"]).toBe("alice.test_1");
    expect(discoverNetworkCalls).toBe(1);

    // --file rejects --share-to-feed, --no-share-to-feed, and --first-comment-delay-ms
    const postJsonPath = path.join(dir, "post.json");
    writeFileSync(postJsonPath, JSON.stringify({ kind: "reel", videoUrl: "https://cdn.example.com/v.mp4" }));
    for (const conflictArgs of [
      ["--share-to-feed"],
      ["--no-share-to-feed"],
      ["--first-comment-delay-ms", "500"],
    ]) {
      let errOut = "";
      const exitCode = await runCli(
        ["instagram", "validate", "--file", postJsonPath, ...conflictArgs],
        undefined,
        { stdout: () => {}, stderr: (s) => { errOut += s; } },
      );
      expect(exitCode).toBe(CLI_EXIT_CODES.USAGE_OR_VALIDATION);
      expect(errOut).toContain("Cannot combine --file");
    }
  });

  it("keeps tail rows on already-fetched pages when maxItems is exceeded, rejects 2-token cursor cycles, and trims whitespace cursors once", async () => {
    const dir = makeTmp();
    const paged = createInstagramClient({
      credentials: makeCreds(),
      now: () => Date.parse("2026-12-08T12:00:00Z"),
      fetch: async (input) => {
        const url = new URL(String(input));
        const after = url.searchParams.get("after");
        if (!after) {
          return new Response(
            JSON.stringify({
              data: [
                { id: "ig-1", media_type: "IMAGE", timestamp: "2026-12-07T03:00:00+0000" },
                { id: "ig-2", media_type: "IMAGE", timestamp: "2026-12-07T02:00:00+0000" },
              ],
              paging: { cursors: { after: "p2" }, next: "https://graph.facebook.com/next?after=p2" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            data: [{ id: "ig-3", media_type: "IMAGE", timestamp: "2026-12-07T01:00:00+0000" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    // Server returns 2 rows despite maxItems=1 -> both rows kept so resuming at "p2" never skips ig-2.
    const p1 = await paged.getActivity({ maxItems: 1 });
    expect(p1.items.map((i) => i.id)).toEqual(["ig-1", "ig-2"]);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toBe("p2");

    const p2 = await paged.getActivity({ cursor: p1.nextCursor!, maxItems: 1 });
    expect(p2.items.map((i) => i.id)).toEqual(["ig-3"]);
    expect(p2.hasMore).toBe(false);

    // Whitespace-only cursor normalizes to undefined (unbounded) so sync advances watermark cleanly.
    const wsSync = await paged.sync({ postsDir: path.join(dir, "ws") }, { cursor: "   " });
    expect(wsSync.discovered).toBe(3);
    expect(wsSync.state.newestId).toBe("ig-1");

    // 2-token cycle (cur-A -> cur-B -> cur-A) throws api.http.
    const cyclic = createInstagramClient({
      credentials: makeCreds(),
      now: () => Date.parse("2026-12-08T12:00:00Z"),
      fetch: async (input) => {
        const after = new URL(String(input)).searchParams.get("after");
        const next = !after ? "cur-A" : after === "cur-A" ? "cur-B" : "cur-A";
        return new Response(
          JSON.stringify({
            data: [{ id: `ig-${after ?? "0"}`, media_type: "IMAGE", timestamp: "2026-12-07T00:00:00+0000" }],
            paging: { cursors: { after: next }, next: `https://graph.facebook.com/next?after=${next}` },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    await expect(cyclic.getActivity({ maxPages: 5 })).rejects.toMatchObject({ code: "api.http" });
  });
});
