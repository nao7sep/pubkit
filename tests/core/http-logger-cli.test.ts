import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parseDownloadMediaFlag, parseStorage } from "../../src/cli-shared.ts";
import { isDirectInvocation, runCli } from "../../src/cli.ts";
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

    expect(parseDownloadMediaFlag({})).toBeUndefined();
    expect(parseDownloadMediaFlag({ "download-media": true })).toBe(true);
    expect(parseDownloadMediaFlag({ "no-download-media": true })).toBe(false);
    expect(() =>
      parseDownloadMediaFlag({ "download-media": true, "no-download-media": true }),
    ).toThrowError();
  });

  it("prints --help/-h to stdout and usage errors to stderr across root, platforms, and all 41 subcommands, rejects prototype-key commands with exit 2, and never leaks extra positionals to logs", async () => {
    const allCommands: Record<string, string[]> = {
      x: ["validate", "me", "post", "thread", "delete", "get", "sync", "refresh-metrics", "search", "list-tweets", "resolve-user"],
      bluesky: ["validate", "resolve", "identity", "post", "thread", "delete", "get", "sync", "refresh-metrics", "search", "feed", "list-feed"],
      threads: ["validate", "me", "post", "thread", "delete", "sync", "refresh-metrics", "account-insights", "search", "profile"],
      instagram: ["validate", "post", "delete", "sync", "refresh-metrics", "account-insights", "discover-profile", "hashtag-search"],
    };

    // Root --help / -h -> stdout, exit 0; missing platform -> stderr, exit 2.
    for (const flag of ["--help", "-h"]) {
      let stdout = "";
      let stderr = "";
      const code = await runCli([flag], undefined, {
        stdout: (s) => {
          stdout += s;
        },
        stderr: (s) => {
          stderr += s;
        },
      });
      expect(code).toBe(CLI_EXIT_CODES.SUCCESS);
      expect(stdout).toContain("Usage:");
      expect(stderr).toBe("");
    }
    {
      let stdout = "";
      let stderr = "";
      const code = await runCli([], undefined, {
        stdout: (s) => {
          stdout += s;
        },
        stderr: (s) => {
          stderr += s;
        },
      });
      expect(code).toBe(CLI_EXIT_CODES.USAGE_OR_VALIDATION);
      expect(stdout).toBe("");
      expect(stderr).toContain("Usage:");
    }

    for (const [platform, commands] of Object.entries(allCommands)) {
      // Platform-level --help / -h -> stdout, exit 0; missing command -> stderr, exit 2.
      for (const flag of ["--help", "-h"]) {
        let stdout = "";
        let stderr = "";
        const code = await runCli([platform, flag], undefined, {
          stdout: (s) => {
            stdout += s;
          },
          stderr: (s) => {
            stderr += s;
          },
        });
        expect(code).toBe(CLI_EXIT_CODES.SUCCESS);
        expect(stdout).toContain(`pubkit ${platform} <command>`);
        expect(stderr).toBe("");
      }
      {
        let stdout = "";
        let stderr = "";
        const code = await runCli([platform], undefined, {
          stdout: (s) => {
            stdout += s;
          },
          stderr: (s) => {
            stderr += s;
          },
        });
        expect(code).toBe(CLI_EXIT_CODES.USAGE_OR_VALIDATION);
        expect(stdout).toBe("");
        expect(stderr).toContain(`pubkit ${platform} <command>`);
      }

      for (const command of commands) {
        let stdout = "";
        let stderr = "";
        const code = await runCli([platform, command, "--help"], undefined, {
          stdout: (s) => {
            stdout += s;
          },
          stderr: (s) => {
            stderr += s;
          },
        });
        expect(code).toBe(CLI_EXIT_CODES.SUCCESS);
        expect(stdout).toContain(`pubkit ${platform} ${command}`);
        expect(stdout).toContain("Options:");
        expect(stdout).toContain("-h, --help");
        if (command === "sync") {
          expect(stdout).toContain("--cursor");
        }
        expect(stderr).toBe("");
      }
    }

    // Prototype-key command names must exit 2 (usage error) on stderr, never exit 1 via TypeError.
    for (const [platform, badCmd] of [
      ["x", "constructor"],
      ["bluesky", "toString"],
      ["threads", "valueOf"],
      ["instagram", "__proto__"],
    ] as const) {
      let stdout = "";
      let stderr = "";
      const code = await runCli([platform, badCmd, "--help"], undefined, {
        stdout: (s) => {
          stdout += s;
        },
        stderr: (s) => {
          stderr += s;
        },
      });
      expect(code).toBe(CLI_EXIT_CODES.USAGE_OR_VALIDATION);
      expect(stdout).toBe("");
      expect(stderr).toContain("args.invalid");
    }

    // Extra positional draft text must never leak into stderr or --log-file diagnostics.
    const dir = await makeTempDir();
    const logFile = path.join(dir, "usage.jsonl");
    const draftLeak = "PRIVATE-DRAFT-CAPTION-DO-NOT-LOG";
    let errOut = "";
    const code = await runCli(["--log-file", logFile, "instagram", "validate", draftLeak], undefined, {
      stderr: (s) => {
        errOut += s;
      },
    });
    expect(code).toBe(CLI_EXIT_CODES.USAGE_OR_VALIDATION);
    expect(errOut).not.toContain(draftLeak);
    const logged = await readFile(logFile, "utf8");
    expect(logged).not.toContain(draftLeak);
  });

  it("stops scanning -h/--help and global options after -- option terminator", async () => {
    // `pubkit threads search -- --help` must pass `--help` as a positional query instead of showing help.
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "threads-creds.json");
    const { writeFile } = await import("node:fs/promises");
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
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input) => {
      const url = new URL(String(input));
      seenQueries.push(url.searchParams.get("q") ?? "");
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      let stdout = "";
      let stderr = "";
      const code = await runCli(
        ["threads", "search", "--credentials", credsPath, "--", "--help"],
        undefined,
        {
          stdout: (s) => {
            stdout += s;
          },
          stderr: (s) => {
            stderr += s;
          },
        },
      );
      expect(code).toBe(CLI_EXIT_CODES.SUCCESS);
      expect(stderr).toBe("");
      expect(seenQueries).toEqual(["--help"]);
      expect(JSON.parse(stdout)).toMatchObject({ items: [] });

      // Global flags after `--` (e.g. `--compact`, `--log-file`) must not be consumed as global flags.
      let compactOut = "";
      const compactCode = await runCli(
        ["threads", "search", "--credentials", credsPath, "--", "--compact"],
        undefined,
        {
          stdout: (s) => {
            compactOut += s;
          },
          stderr: () => {},
        },
      );
      expect(compactCode).toBe(CLI_EXIT_CODES.SUCCESS);
      expect(seenQueries).toEqual(["--help", "--compact"]);
      // Pretty-printed JSON (contains newline indentation), proving `--compact` was not parsed globally.
      expect(compactOut).toContain("\n  ");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("matches direct CLI invocation case-insensitively on win32 and case-sensitively on POSIX", () => {
    const fakeResolve = (p: string) => p;
    const sampleUrl = pathToFileURL("/opt/pubkit/dist/cli.js").href;
    const selfPath = fileURLToPath(sampleUrl);
    expect(
      isDirectInvocation(
        "c:\\work\\pubkit\\dist\\cli.js",
        sampleUrl,
        "win32",
        (p) => (p === selfPath ? "C:\\Work\\pubkit\\dist\\cli.js" : p),
      ),
    ).toBe(true);
    expect(
      isDirectInvocation(
        "/Opt/pubkit/dist/cli.js",
        sampleUrl,
        "darwin",
        fakeResolve,
      ),
    ).toBe(false);
    expect(isDirectInvocation(undefined, sampleUrl, "win32", fakeResolve)).toBe(false);
  });

  it("gates debug logs, emits log.serialization_failed on getter throws, latches write-failure stderr once, and scrubs user content keys", async () => {
    const captured: DiagnosticLogEntry[] = [];
    const stderrLines: string[] = [];
    const dir = await makeTempDir();
    // Point logFile at a directory path so appendFile fails deterministically on every write.
    const logger = createLogger({
      logFile: dir,
      debug: false,
      onLog: (e) => captured.push(e),
      stderr: (line) => stderrLines.push(line),
    });

    logger.debug("internal.tick", "Hidden by default");
    expect(captured).toHaveLength(0);

    logger.info("post.check", "Sanitized data", {
      id: "1",
      title: "Private title",
      altText: "Private alt",
      firstComment: "Private first comment",
    });
    expect(captured[0]?.data).toEqual({ id: "1" });

    const throwingObj: Record<string, unknown> = {};
    Object.defineProperty(throwingObj, "boom", {
      enumerable: true,
      get() {
        throw new Error("getter exploded");
      },
    });
    logger.info("orig.event", "Boom", throwingObj);
    expect(captured[1]?.level).toBe("warn");
    expect(captured[1]?.event).toBe("log.serialization_failed");
    expect(captured[1]?.data?.["originalEvent"]).toBe("orig.event");

    await logger.flush();
    // Two writes failed against directory target, but stderr warning is latched once.
    expect(stderrLines).toHaveLength(1);

    const debugCaptured: DiagnosticLogEntry[] = [];
    const debugLogger = createLogger({ debug: true, onLog: (e) => debugCaptured.push(e) });
    debugLogger.debug("internal.tick", "Visible when enabled");
    expect(debugCaptured).toHaveLength(1);
    expect(debugCaptured[0]?.level).toBe("debug");
  });
});
