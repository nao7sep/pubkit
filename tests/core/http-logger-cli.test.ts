import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseDownloadMediaFlag, parseStorage } from "../../src/cli-shared.ts";
import { runCli } from "../../src/cli.ts";
import {
  CLI_EXIT_CODES,
  HttpTransport,
  PubKitError,
  REDACTED,
  createLogger,
  isPubKitError,
  parseRateLimitHeaders,
  type DiagnosticLogEntry,
} from "../../src/core/index.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pubkit-http-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("HttpTransport", () => {
  it("parses X and Meta rate-limit headers cleanly without global cross-host blocking", async () => {
    const headers = new Headers({
      "x-rate-limit-limit": "100",
      "x-rate-limit-remaining": "0",
      "x-rate-limit-reset": "1800000000",
      "retry-after": "30",
      "x-app-usage": JSON.stringify({ call_count: 85, total_cputime: 10, total_time: 12 }),
    });
    const info = parseRateLimitHeaders(headers, 1_000_000);
    expect(info?.remaining).toBe(0);
    expect(info?.retryAfterMs).toBe(30_000);
    expect(info?.usagePercent).toBe(85);

    let calls = 0;
    const http = new HttpTransport({
      now: () => 1_000_000,
      fetch: async (input) => {
        calls += 1;
        if (String(input).includes("api.example.com")) {
          return new Response("{}", { status: 429, headers: { "retry-after": "10" } });
        }
        return new Response('{"ok":true}', { status: 200 });
      },
    });

    const first = await http.requestJson("https://api.example.com/test");
    expect(first.status).toBe(429);
    expect(first.rateLimit?.retryAfterMs).toBe(10_000);
    // Unrelated host must NOT be blocked by api.example.com's 429.
    const other = await http.requestJson("https://other.example.org/ok");
    expect(other.status).toBe(200);
    expect(calls).toBe(2);
  });

  it("streams binary downloads atomically with SHA-256 and rejects empty or HTML responses", async () => {
    const dir = await makeTempDir();
    const dest = path.join(dir, "media", "asset.png");
    const payload = Buffer.from("fake-png-bytes-12345");

    const http = new HttpTransport({
      fetch: async (input) => {
        const u = String(input);
        if (u.endsWith("/html")) {
          return new Response("<html>error</html>", { status: 200, headers: { "content-type": "text/html" } });
        }
        if (u.endsWith("/empty")) {
          return new Response(new Uint8Array(0), { status: 200, headers: { "content-type": "image/png" } });
        }
        return new Response(payload, {
          status: 200,
          headers: { "content-type": "image/png", etag: '"etag-v1"' },
        });
      },
    });

    const r1 = await http.downloadBinaryAtomic("https://cdn.example.com/a.png", dest);
    expect(r1.status).toBe(200);
    expect(r1.written).toBe(true);
    expect(r1.bytes).toBe(payload.byteLength);
    expect(r1.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(await readFile(dest)).toEqual(payload);

    await expect(http.downloadBinaryAtomic("https://cdn.example.com/html", path.join(dir, "bad.png"))).rejects.toSatisfy(
      (err: unknown) => isPubKitError(err) && err.code === "media.processingFailed",
    );
    await expect(http.downloadBinaryAtomic("https://cdn.example.com/empty", path.join(dir, "empty.png"))).rejects.toSatisfy(
      (err: unknown) => isPubKitError(err) && err.code === "media.processingFailed",
    );
  });
});

describe("JsonlLogger and CLI runner", () => {
  it("writes Universal JSON Lines with secret redaction and user-content exclusion", async () => {
    const dir = await makeTempDir();
    const logFile = path.join(dir, "run.jsonl");
    const entries: DiagnosticLogEntry[] = [];
    const logger = createLogger({
      logFile,
      secrets: ["tok-secret-9999"],
      onLog: (e) => entries.push(e),
      now: () => Date.parse("2026-12-08T05:00:00.123Z"),
    });

    logger.info("x.post.created", "Created post using tok-secret-9999", {
      id: "999",
      text: "Secret user post body",
      token: "tok-secret-9999",
    });
    await logger.flush();

    const disk = (await readFile(logFile, "utf8")).trim().split("\n");
    expect(disk.length).toBe(1);
    const parsed = JSON.parse(disk[0]!) as DiagnosticLogEntry;
    expect(parsed.time).toBe("2026-12-08T05:00:00.123Z");
    expect(parsed.message).toContain(REDACTED);
    expect(parsed.message).not.toContain("tok-secret-9999");
    expect(parsed.data?.["id"]).toBe("999");
    expect(parsed.data?.["token"]).toBe(REDACTED);
    expect("text" in (parsed.data ?? {})).toBe(false);
    expect(entries.length).toBe(1);
  });

  it("maps PubKitError codes to deterministic CLI exit codes and emits JSON stdout", async () => {
    let stdout = "";
    let stderr = "";
    const code = await runCli(
      ["x", "ping", "--compact"],
      {
        x: async (ctx) => {
          ctx.writeStdout({ ok: true, args: ctx.args });
          return CLI_EXIT_CODES.SUCCESS;
        },
      },
      {
        stdout: (s) => {
          stdout += s;
        },
        stderr: (s) => {
          stderr += s;
        },
      },
    );
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toBe('{"ok":true,"args":["ping"]}\n');

    let errStderr = "";
    const authCode = await runCli(
      ["x", "post"],
      {
        x: async () => {
          throw new PubKitError("auth.failed", "Rejected Bearer topsecret12345");
        },
      },
      {
        stderr: (s) => {
          errStderr += s;
        },
      },
    );
    expect(authCode).toBe(CLI_EXIT_CODES.AUTH_ERROR);
    expect(errStderr).not.toContain("topsecret12345");
    expect(errStderr).toContain(REDACTED);
  });

  it("parses --dir shorthand alongside explicit storage overrides, rejects empty overrides, and handles --no-download-media", () => {
    const basic = parseStorage({ dir: "/tmp/pub/sns/x" });
    expect(basic).toEqual({
      dir: "/tmp/pub/sns/x",
      metadataDir: undefined,
      stateFile: undefined,
      mediaDir: undefined,
      imagesDir: undefined,
      videosDir: undefined,
      grouping: "ym",
    });

    const withOverride = parseStorage({ dir: "/tmp/pub/sns/x", "posts-dir": "/tmp/custom/posts", grouping: "flat" });
    expect(withOverride.dir).toBe("/tmp/pub/sns/x");
    expect(withOverride.postsDir).toBe("/tmp/custom/posts");
    expect(withOverride.grouping).toBe("flat");

    expect(() => parseStorage({ dir: "  " })).toThrowError();
    expect(() => parseStorage({ dir: "/tmp/pub/sns/x", "posts-dir": "" })).toThrowError();
    expect(() => parseStorage({ dir: "/tmp/pub/sns/x", "videos-dir": "   " })).toThrowError();
    expect(() => parseStorage({})).toThrowError();

    expect(parseDownloadMediaFlag({})).toBeUndefined();
    expect(parseDownloadMediaFlag({ "download-media": true })).toBe(true);
    expect(parseDownloadMediaFlag({ "no-download-media": true })).toBe(false);
    expect(() =>
      parseDownloadMediaFlag({ "download-media": true, "no-download-media": true }),
    ).toThrowError();
  });

  it("prints per-subcommand --help with option documentation across all four platforms", async () => {
    const cases: Array<[string[], string[]]> = [
      [["x", "sync", "--help"], ["pubkit x sync", "--dir <path>", "--no-download-media", "--include-private-metrics"]],
      [["x", "search", "--help"], ["pubkit x search", "--archive", "--sort-order"]],
      [["bluesky", "search", "--help"], ["pubkit bluesky search", "--author", "--lang", "--tag"]],
      [["threads", "post", "--help"], ["pubkit threads post", "--topic-tag", "--reply-control", "--dry-run"]],
      [["instagram", "post", "--help"], ["pubkit instagram post", "--video-path", "--first-comment", "--hashtag-policy"]],
    ];

    for (const [argv, expectedSnippets] of cases) {
      let stderr = "";
      const code = await runCli(argv, undefined, {
        stderr: (s) => {
          stderr += s;
        },
      });
      expect(code).toBe(CLI_EXIT_CODES.SUCCESS);
      for (const snippet of expectedSnippets) {
        expect(stderr).toContain(snippet);
      }
    }
  });
});
