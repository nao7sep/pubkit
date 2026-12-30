import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseStorage, readTextOption } from "../../src/cli-shared.ts";
import { parseRateLimitHeaders } from "../../src/core/http.ts";
import {
  CLI_EXIT_CODES,
  HttpTransport,
  JsonlLogger,
  REDACTED,
  isPubKitError,
} from "../../src/core/index.ts";
import { execCli, useTempDirs, withMockGlobalFetch } from "../helpers.ts";

const makeTmp = useTempDirs("pubkit-http-");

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
    const other = await http.requestJson("https://other.example.org/ok");
    expect(other.status).toBe(200);
    expect(calls).toBe(2);
  });

  it("streams binary downloads atomically with SHA-256 and rejects empty or HTML responses", async () => {
    const dir = makeTmp();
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
    let htmlCancelled = false;
    let errCancelled = false;
    const cancelHttp = new HttpTransport({
      fetch: async (input) => {
        const u = String(input);
        const makeStream = (onCancel: () => void) =>
          new ReadableStream<Uint8Array>({
            cancel() {
              onCancel();
            },
          });
        if (u.endsWith("/404")) {
          return new Response(makeStream(() => { errCancelled = true; }), { status: 404 });
        }
        return new Response(makeStream(() => { htmlCancelled = true; }), {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      },
    });
    await expect(cancelHttp.downloadBinaryAtomic("https://cdn.example.com/404", path.join(dir, "404.png"))).rejects.toSatisfy(
      (err: unknown) => isPubKitError(err) && err.code === "api.notFound",
    );
    await expect(cancelHttp.downloadBinaryAtomic("https://cdn.example.com/bad", path.join(dir, "bad2.png"))).rejects.toSatisfy(
      (err: unknown) => isPubKitError(err) && err.code === "media.processingFailed",
    );
    expect(errCancelled).toBe(true);
    expect(htmlCancelled).toBe(true);
  });

  it("preserves cause chains without duplicate network logs or depth truncation, and aborts stdin reads on signal", async () => {
    const dir = makeTmp();
    const logFile = path.join(dir, "deep.jsonl");
    const logger = new JsonlLogger({ logFile });
    const rootCause = new TypeError("socket hang up");
    const http = new HttpTransport({
      logger,
      fetch: async () => {
        throw rootCause;
      },
    });
    await expect(http.requestJson("https://api.example.com/fail")).rejects.toSatisfy(
      (err: unknown) =>
        isPubKitError(err) &&
        err.code === "api.network" &&
        err.cause !== rootCause &&
        err.cause instanceof Error &&
        err.cause.name === "TypeError" &&
        err.cause.message === "socket hang up",
    );

    const rawSecret = "tok-malformed-header-secret";
    const nestedErr = new TypeError(`Headers.append: "Bearer ${rawSecret}\\nbad" is an invalid header value.`);
    const fetchErr = new TypeError(`fetch failed for Bearer ${rawSecret}`, { cause: nestedErr });
    const secretHttp = new HttpTransport({
      secrets: [rawSecret],
      fetch: async () => {
        throw fetchErr;
      },
    });
    await expect(secretHttp.requestJson("https://api.example.com/fail")).rejects.toSatisfy((err: unknown) => {
      if (!isPubKitError(err) || err.code !== "api.network") return false;
      const cause = err.cause as Error & { cause?: Error };
      return (
        cause !== fetchErr &&
        cause.cause !== nestedErr &&
        !err.message.includes(rawSecret) &&
        !cause.message.includes(rawSecret) &&
        !(cause.stack ?? "").includes(rawSecret) &&
        !String(cause.cause?.message ?? "").includes(rawSecret) &&
        !(cause.cause?.stack ?? "").includes(rawSecret)
      );
    });

    const deep = new Error("l1", {
      cause: new Error("l2", {
        cause: new Error("l3", {
          cause: new Error("l4", {
            cause: new Error("l5", {
              cause: new Error("l6-deepest"),
            }),
          }),
        }),
      }),
    });
    logger.error("test.deep", "Deep cause chain", undefined, deep);
    await logger.flush();

    const lines = (await readFile(logFile, "utf8")).trim().split("\n");
    expect(lines.some((line) => line.includes("http.network_error"))).toBe(false);
    expect(lines.some((line) => line.includes("l6-deepest"))).toBe(true);

    const ac = new AbortController();
    const pending = readTextOption(undefined, "-", ac.signal);
    ac.abort(new Error("sigint"));
    await expect(pending).rejects.toSatisfy((err: unknown) => isPubKitError(err) && err.code === "cancelled");
  });

  it("routes requestJson and downloadBinaryAtomic through subclass-overridden requestRaw", async () => {
    const dir = makeTmp();
    const intercepted: string[] = [];
    class InterceptingTransport extends HttpTransport {
      override async requestRaw(url: string): Promise<Response> {
        intercepted.push(url);
        if (url.endsWith("/data.json")) {
          return new Response('{"ok":true}', {
            status: 200,
            headers: { "content-type": "application/json", "x-rate-limit-remaining": "7" },
          });
        }
        return new Response(Buffer.from("bin"), {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
    }
    const transport = new InterceptingTransport({
      fetch: async () => {
        throw new Error("should not call base fetch when requestRaw is overridden");
      },
    });
    const jsonRes = await transport.requestJson<{ ok: boolean }>("https://api.example.com/data.json");
    expect(jsonRes.data).toEqual({ ok: true });
    expect(jsonRes.rateLimit?.remaining).toBe(7);

    const dlRes = await transport.downloadBinaryAtomic("https://cdn.example.com/file.bin", path.join(dir, "file.bin"));
    expect(dlRes.bytes).toBe(3);
    expect(intercepted).toEqual(["https://api.example.com/data.json", "https://cdn.example.com/file.bin"]);
  });
});

describe("JsonlLogger and CLI runner", () => {
  it("writes Universal JSON Lines with secret redaction, user-content exclusion, and latched write-failure warning", async () => {
    const dir = makeTmp();
    const logFile = path.join(dir, "run.jsonl");
    const logger = new JsonlLogger({ logFile });
    logger.addSecrets(["tok-secret-9999"]);

    logger.info("x.post.created", "Created post using tok-secret-9999", {
      id: "999",
      text: "Secret user post body",
      title: "Private title",
      altText: "Private alt",
      firstComment: "Private first comment",
      token: "tok-secret-9999",
    });
    await logger.flush();

    const disk = (await readFile(logFile, "utf8")).trim().split("\n");
    expect(disk.length).toBe(1);
    const parsed = JSON.parse(disk[0]!) as { message: string; data?: Record<string, unknown> };
    expect(parsed.message).toContain(REDACTED);
    expect(parsed.message).not.toContain("tok-secret-9999");
    expect(parsed.data).toEqual({ id: "999", token: REDACTED });

    // Pointing logFile at a directory triggers deterministic write failure; warning is latched once.
    const stderrLines: string[] = [];
    const failing = new JsonlLogger({ logFile: dir, stderr: (line) => stderrLines.push(line) });
    failing.info("a", "first");
    failing.info("b", "second");
    await failing.flush();
    expect(stderrLines).toHaveLength(1);
  });

  it("parses --dir shorthand alongside explicit storage overrides and rejects empty overrides", () => {
    const basic = parseStorage({ dir: "/tmp/archive/x" });
    expect(basic).toEqual({
      dir: "/tmp/archive/x",
      metadataDir: undefined,
      stateFile: undefined,
      mediaDir: undefined,
      imagesDir: undefined,
      videosDir: undefined,
      grouping: "ym",
    });

    const withOverride = parseStorage({ dir: "/tmp/archive/x", "posts-dir": "/tmp/custom/posts", grouping: "flat" });
    expect(withOverride.dir).toBe("/tmp/archive/x");
    expect(withOverride.postsDir).toBe("/tmp/custom/posts");
    expect(withOverride.grouping).toBe("flat");

    expect(() => parseStorage({ dir: "  " })).toThrowError();
    expect(() => parseStorage({ dir: "/tmp/archive/x", "posts-dir": "" })).toThrowError();
    expect(() => parseStorage({ dir: "/tmp/archive/x", "videos-dir": "   " })).toThrowError();
    expect(() => parseStorage({})).toThrowError();
  });

  it("handles root/platform/subcommand help, prototype-key commands, deterministic exit codes, and never leaks extra positionals to logs", async () => {
    const rootHelp = await execCli(["--help"]);
    expect(rootHelp.code).toBe(CLI_EXIT_CODES.SUCCESS);
    expect(rootHelp.stdout).toContain("Usage:");
    expect(rootHelp.stderr).toBe("");

    const missingPlatform = await execCli([]);
    expect(missingPlatform.code).toBe(CLI_EXIT_CODES.USAGE_OR_VALIDATION);
    expect(missingPlatform.stderr).toContain("Usage:");

    const subHelp = await execCli(["x", "sync", "--help"]);
    expect(subHelp.code).toBe(CLI_EXIT_CODES.SUCCESS);
    expect(subHelp.stdout).toContain("pubkit x sync");
    expect(subHelp.stdout).toContain("--cursor");

    // Prototype-key command names must exit 2 (usage error) on stderr, never exit 1 via TypeError.
    for (const [platform, badCmd] of [
      ["x", "constructor"],
      ["bluesky", "toString"],
      ["threads", "valueOf"],
      ["instagram", "__proto__"],
    ] as const) {
      const res = await execCli([platform, badCmd, "--help"]);
      expect(res.code).toBe(CLI_EXIT_CODES.USAGE_OR_VALIDATION);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain("args.invalid");
    }

    // Extra positional draft text must never leak into stderr or --log-file diagnostics.
    const dir = makeTmp();
    const logFile = path.join(dir, "usage.jsonl");
    const draftLeak = "PRIVATE-DRAFT-CAPTION-DO-NOT-LOG";
    const leakRes = await execCli(["--log-file", logFile, "instagram", "post", "--dry-run", draftLeak]);
    expect(leakRes.code).toBe(CLI_EXIT_CODES.USAGE_OR_VALIDATION);
    expect(leakRes.stderr).not.toContain(draftLeak);
    const logged = await readFile(logFile, "utf8");
    expect(logged).not.toContain(draftLeak);
  });

  it("stops scanning -h/--help and global options after -- option terminator", async () => {
    const dir = makeTmp();
    const credsPath = path.join(dir, "threads-creds.json");
    await writeFile(
      credsPath,
      JSON.stringify({
        format: "pubkit/threads-credentials@1",
        account: { userId: "th1" },
        auth: { accessToken: "tok" },
      }),
      { mode: 0o600 },
    );

    const seenQueries: string[] = [];
    await withMockGlobalFetch(
      (async (input) => {
        const url = new URL(String(input));
        seenQueries.push(url.searchParams.get("q") ?? "");
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
      async () => {
        const res = await execCli(["threads", "search", "--credentials", credsPath, "--", "--help"]);
        expect(res.code).toBe(CLI_EXIT_CODES.SUCCESS);
        expect(res.stderr).toBe("");
        expect(seenQueries).toEqual(["--help"]);
        expect(JSON.parse(res.stdout)).toMatchObject({ items: [] });

        const compactRes = await execCli(["threads", "search", "--credentials", credsPath, "--", "--compact"]);
        expect(compactRes.code).toBe(CLI_EXIT_CODES.SUCCESS);
        expect(seenQueries).toEqual(["--help", "--compact"]);
        expect(compactRes.stdout).toContain("\n  ");
      },
    );
  });
});
