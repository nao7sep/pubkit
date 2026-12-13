import { mkdir, mkdtemp, readFile, rm, stat, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { renameWithRetry } from "../../src/core/canonical.ts";
import {
  SYNC_STATE_FORMAT,
  canonicalJson,
  isPubKitError,
  orderOldestFirst,
  readSyncState,
  resolveMediaFilePath,
  resolveMetadataFilePath,
  resolvePostFilePath,
  resolveStorageLayout,
  updateUtcWatermark,
  writeCanonicalJsonIfChanged,
  writeSyncState,
} from "../../src/core/index.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pubkit-storage-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("canonicalJson and atomic write-if-changed", () => {
  it("recursively sorts keys verbatim without mutating archived strings (no global NFC), uses 2-space LF with trailing newline", () => {
    const compatKanji = "神"; // U+FA19 must stay verbatim on disk without NFC mutation.
    const json = canonicalJson({
      z: 1,
      a: { d: compatKanji, b: [3, 2, 1], c: undefined },
    });
    expect(json).toBe('{\n  "a": {\n    "b": [\n      3,\n      2,\n      1\n    ],\n    "d": "神"\n  },\n  "z": 1\n}\n');
  });

  it("skips rewriting when serialized bytes match, preserving mtime", async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, "2026", "12", "post-1.json");
    const first = await writeCanonicalJsonIfChanged(target, { b: 2, a: 1 });
    expect(first.written).toBe(true);
    const mtime1 = (await stat(target)).mtimeMs;

    const second = await writeCanonicalJsonIfChanged(target, { a: 1, b: 2 });
    expect(second.written).toBe(false);
    const mtime2 = (await stat(target)).mtimeMs;
    expect(mtime2).toBe(mtime1);

    const third = await writeCanonicalJsonIfChanged(target, { a: 1, b: 3 });
    expect(third.written).toBe(true);
    expect(await readFile(target, "utf8")).toContain('"b": 3');
  });
});

describe("configurable StorageLayout and sync-state helpers", () => {
  it("routes posts, optional metadata, state, and per-kind media binaries with fallbacks", () => {
    const layout = resolveStorageLayout({
      postsDir: "/tmp/archive/posts",
      metadataDir: "/tmp/archive/meta",
      mediaDir: "/tmp/archive/media",
      videosDir: "/tmp/external/videos",
      grouping: "ym",
    });

    expect(layout.stateFile).toBe(path.join("/tmp/archive/posts", "sync-state.json"));
    expect(resolvePostFilePath(layout, { id: "100", createdAt: "2027-01-01T00:30:00+09:00" })).toBe(
      path.join("/tmp/archive/posts", "2026", "12", "100.json"),
    );
    expect(resolveMetadataFilePath(layout, { id: "100", createdAt: "2026-12-08T01:00:00Z" })).toBe(
      path.join("/tmp/archive/meta", "2026", "12", "100.json"),
    );
    expect(
      resolveMediaFilePath(layout, {
        postId: "100",
        mediaId: "m1",
        kind: "image",
        ext: ".jpg",
        createdAt: "2026-12-08T01:00:00Z",
      }),
    ).toBe(path.join("/tmp/archive/media", "2026", "12", "100-m1.jpg"));
    expect(
      resolveMediaFilePath(layout, {
        postId: "100",
        mediaId: "100",
        kind: "video",
        ext: "mp4",
        createdAt: "2026-12-08T01:00:00Z",
      }),
    ).toBe(path.join("/tmp/external/videos", "2026", "12", "100.mp4"));
    expect(
      resolveMediaFilePath(layout, {
        postId: "100",
        mediaId: "v1",
        kind: "video",
        ext: "mp4",
        createdAt: "2026-12-08T01:00:00Z",
      }),
    ).toBe(path.join("/tmp/external/videos", "2026", "12", "100-v1.mp4"));
  });

  it("supports dir root shorthand, rejects empty overrides and same physical postsDir/metadataDir (including symlinks and case aliases), and normalizes media extensions", async () => {
    const rooted = resolveStorageLayout({ dir: "/tmp/sns/x" });
    expect(rooted.postsDir).toBe(path.join("/tmp/sns/x", "posts"));
    expect(rooted.metadataDir).toBe(path.join("/tmp/sns/x", "meta"));
    expect(rooted.mediaDir).toBe(path.join("/tmp/sns/x", "media"));
    expect(rooted.stateFile).toBe(path.join("/tmp/sns/x", "sync-state.json"));
    expect(resolveMetadataFilePath(rooted, { id: "42", createdAt: "2026-12-08T01:00:00Z" })).toBe(
      path.join("/tmp/sns/x", "meta", "2026", "12", "42.json"),
    );

    const overridden = resolveStorageLayout({
      dir: "/tmp/sns/x",
      videosDir: "/tmp/ext/vid",
    });
    expect(overridden.videosDir).toBe("/tmp/ext/vid");
    expect(overridden.imagesDir).toBe(path.join("/tmp/sns/x", "media"));

    // Extension trimming, lowercasing, and invalid extension rejection
    expect(
      resolveMediaFilePath(rooted, {
        postId: "100",
        mediaId: "m1",
        kind: "image",
        ext: " .JPG ",
        createdAt: "2026-12-08T01:00:00Z",
      }),
    ).toBe(path.join("/tmp/sns/x", "media", "2026", "12", "100-m1.jpg"));
    expect(() =>
      resolveMediaFilePath(rooted, {
        postId: "100",
        mediaId: "m1",
        kind: "image",
        ext: "tar.gz",
        createdAt: "2026-12-08T01:00:00Z",
      }),
    ).toThrowError();

    // Empty root or empty explicit override must throw instead of silently falling back
    expect(() => resolveStorageLayout({ dir: "   " })).toThrowError();
    expect(() => resolveStorageLayout({ dir: "/tmp/sns/x", postsDir: "  " })).toThrowError();
    expect(() => resolveStorageLayout({ dir: "/tmp/sns/x", videosDir: "" })).toThrowError();
    expect(() => resolveStorageLayout({})).toThrowError();

    // Reject same physical directory directly, via symlink, and via case alias on macOS/Windows
    expect(() =>
      resolveStorageLayout({ dir: "/tmp/sns/x", metadataDir: "/tmp/sns/x/posts" }),
    ).toThrowError();
    const tmp = await makeTempDir();
    const realPosts = path.join(tmp, "posts");
    const linkPosts = path.join(tmp, "posts-link");
    await mkdir(realPosts);
    await symlink(realPosts, linkPosts);
    expect(() => resolveStorageLayout({ postsDir: realPosts, metadataDir: linkPosts })).toThrowError();
    if (process.platform === "darwin" || process.platform === "win32") {
      expect(() =>
        resolveStorageLayout({ postsDir: realPosts, metadataDir: path.join(tmp, "POSTS") }),
      ).toThrowError();
    }
  });

  it("supports flat grouping, custom callbacks, and rejects path traversal segments", () => {
    const flat = resolveStorageLayout({ postsDir: "/tmp/p", grouping: "flat" });
    expect(resolvePostFilePath(flat, { id: "abc", createdAt: null })).toBe(path.join("/tmp/p", "abc.json"));
    expect(resolveMetadataFilePath(flat, { id: "abc", createdAt: null })).toBeNull();
    expect(
      resolveMediaFilePath(flat, { postId: "abc", mediaId: "m1", kind: "image", ext: "png", createdAt: null }),
    ).toBeNull();

    expect(() => resolvePostFilePath(flat, { id: "../escape", createdAt: null })).toThrowError();
    try {
      resolvePostFilePath(flat, { id: "../escape", createdAt: null });
    } catch (err) {
      expect(isPubKitError(err) && err.code === "args.invalid").toBe(true);
    }
  });

  it("persists sync-state.json deterministically and computes oldest-first & pin-safe watermarks", async () => {
    const dir = await makeTempDir();
    const stateFile = path.join(dir, "sync-state.json");
    expect(await readSyncState(stateFile, "x")).toBeNull();

    await writeSyncState(stateFile, {
      format: SYNC_STATE_FORMAT,
      platform: "x",
      accountId: "123",
      newestId: "30",
      newestCreatedAt: "2026-12-08T03:00:00.000Z",
      lastSyncAt: "2026-12-08T03:05:00.000Z",
      knownIds: ["30", "10", "20", "10"],
    });
    const loaded = await readSyncState(stateFile, "x");
    expect(loaded?.knownIds).toEqual(["10", "20", "30"]);

    const ordered = orderOldestFirst([
      { id: "pinned-old", createdAt: "2025-01-01T00:00:00Z" },
      { id: "newest", createdAt: "2026-12-08T05:00:00Z" },
      { id: "middle", createdAt: "2026-12-07T05:00:00Z" },
    ]);
    expect(ordered.map((x) => x.id)).toEqual(["pinned-old", "middle", "newest"]);

    let wm: { newestId: string | null; newestCreatedAt: string | null } = {
      newestId: null,
      newestCreatedAt: null,
    };
    for (const item of ordered) {
      wm = updateUtcWatermark(wm, item);
    }
    expect(wm.newestId).toBe("newest");
  });

  it("retries transient Windows NTFS rename locks and fails fast on POSIX or non-transient errors", async () => {
    let attempts = 0;
    const fakeWinRename = async () => {
      attempts += 1;
      if (attempts <= 2) {
        const err = Object.assign(new Error("busy"), { code: attempts === 1 ? "EBUSY" : "EPERM" });
        throw err;
      }
    };
    await renameWithRetry("a.tmp", "a.json", {
      platform: "win32",
      renameFn: fakeWinRename as unknown as Parameters<typeof renameWithRetry>[2] extends infer O
        ? O extends { renameFn?: infer R }
          ? R
          : never
        : never,
      delaysMs: [1, 1, 1],
    });
    expect(attempts).toBe(3);

    let posixAttempts = 0;
    await expect(
      renameWithRetry("a.tmp", "a.json", {
        platform: "darwin",
        renameFn: (async () => {
          posixAttempts += 1;
          throw Object.assign(new Error("perm"), { code: "EPERM" });
        }) as unknown as typeof import("node:fs/promises").rename,
        delaysMs: [1, 1],
      }),
    ).rejects.toThrow("perm");
    expect(posixAttempts).toBe(1);

    let nonTransientAttempts = 0;
    await expect(
      renameWithRetry("a.tmp", "a.json", {
        platform: "win32",
        renameFn: (async () => {
          nonTransientAttempts += 1;
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        }) as unknown as typeof import("node:fs/promises").rename,
        delaysMs: [1, 1],
      }),
    ).rejects.toThrow("missing");
    expect(nonTransientAttempts).toBe(1);
  });
});
