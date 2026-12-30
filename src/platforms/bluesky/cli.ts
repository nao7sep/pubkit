/**
 * Thin CLI adapter for `pubkit bluesky <command> [options]`.
 */

import {
  DRY_RUN_CLI_OPTIONS,
  SESSION_CLI_OPTIONS,
  STORAGE_FLAG_NAMES,
  SYNC_CLI_OPTIONS,
  SYNC_FLAG_NAMES,
  enumOpt,
  exitCodeForThreadReceipt,
  intOpt,
  loadThreadFileItems,
  parseCommandArgs,
  parseIndexedImages,
  parsePaginationFlags,
  parseStorage,
  parseSyncFlags,
  readTextOption,
  rejectExtraPositionals,
  rejectUnsupportedFlags,
  requirePositional,
  resolvePlatformClientConfig,
  resolvePlatformCommandHelp,
  runPostDryRun,
  runThreadDryRun,
  type CommandSpec,
} from "../../cli-shared.ts";
import type { PlatformCliContext } from "../../cli.ts";
import { loadBlueskyCredentials } from "../../core/credentials.ts";
import { CLI_EXIT_CODES, PubKitError } from "../../core/errors.ts";
import { HttpTransport } from "../../core/http.ts";
import { BlueskyClient, PUBLIC_API_URL } from "./client.ts";
import { resolveHandleToDid } from "./pds.ts";
import type { BlueskyPostInput } from "./types.ts";
import { validateBlueskyPost } from "./validate.ts";

const BSKY_HELP = `PubKit Bluesky / AT Protocol commands

Usage:
  pubkit bluesky <command> [options]

Commands:
  resolve <handle>       Resolve handle -> DID
  identity               Resolve account DID and custom #atproto_pds endpoint
  post                   Publish a single post (--dry-run validates without sending)
  thread <items.json>    Publish a pre-validated self-reply thread from JSON file
  delete <uri|rkey>      Delete a post by AT-URI or rkey
  get <at-uri...>        Fetch hydrated posts + engagement metrics (auto-batched in groups of 25)
  sync                   Idempotent Canonical JSON sync + lossless getBlob media archival
  refresh-metrics        Refresh engagement metrics in batches of 25 AT-URIs
  search <query>         Search Bluesky posts (author, lang, domain, tag, date, sort)
  feed <url|at-uri>      Fetch posts from a custom feed generator
  list-feed <at-uri>     Fetch posts from a Bluesky list

Common options:
  --credentials <path>   Path to pubkit/bluesky-credentials@1 JSON (or PUBKIT_BLUESKY_CREDENTIALS_FILE)
  --session-file <path>  Optional atomic JWT session cache (recommended!)

Run "pubkit bluesky <command> --help" for command-specific options.
`;

const BSKY_FLAG_HELP: Record<string, string> = {
  credentials: "--credentials <path>         Path to pubkit/bluesky-credentials@1 JSON (or PUBKIT_BLUESKY_CREDENTIALS_FILE)",
  "session-file": "--session-file <path>        JWT session cache file (0600)",
  text: "--text <string>              Post text content (<=300 graphemes)",
  lang: "--lang <bcp47>               Post language or search language filter (repeatable on post)",
  tag: "--tag <name>                 Hashtag metadata or search tag filter (repeatable)",
  sort: "--sort <top|latest>          Search sort order",
  since: "--since <iso-utc>            Return posts at or after UTC ISO-8601 timestamp",
  until: "--until <iso-utc>            Return posts before UTC ISO-8601 timestamp",
  author: "--author <handle|did>        Restrict search results to a single author",
  domain: "--domain <hostname>          Restrict search results to posts linking to <hostname>",
};

const COMMON = ["credentials", "session-file", "timeout-ms"];
const BSKY_COMMANDS: Record<string, CommandSpec> = {
  resolve: { usage: "resolve <handle> [options]", summary: "Resolve a Bluesky handle to its DID", flags: ["timeout-ms"] },
  identity: { usage: "identity [options]", summary: "Resolve account DID and custom #atproto_pds endpoint", flags: COMMON },
  post: {
    usage: "post [options]",
    summary: "Publish a single post (--dry-run validates without sending)",
    flags: [...COMMON, "text", "text-file", "lang", "tag", "image", "alt", "raw-media", "dry-run", "no-file-check"],
  },
  thread: { usage: "thread <items.json> [options]", summary: "Publish a pre-validated self-reply thread from JSON file", flags: [...COMMON, "raw-media", "dry-run", "no-file-check"] },
  delete: { usage: "delete <at-uri|rkey> [options]", summary: "Delete an app.bsky.feed.post record by AT-URI or rkey", flags: COMMON },
  get: { usage: "get <at-uri...> [options]", summary: "Fetch hydrated posts and engagement metrics (auto-batched in groups of 25)", flags: COMMON },
  sync: {
    usage: "sync <--dir <root> | --posts-dir <path>> [options]",
    summary: "Idempotent Canonical JSON sync + lossless getBlob media archival",
    flags: [...COMMON, ...SYNC_FLAG_NAMES, "hydrate-metrics"],
  },
  "refresh-metrics": {
    usage: "refresh-metrics <--dir <root> | --posts-dir <path>> [at-uri...] [options]",
    summary: "Refresh engagement metrics in batches of 25 AT-URIs",
    flags: [...COMMON, ...STORAGE_FLAG_NAMES, "recent-days"],
  },
  search: {
    usage: "search <query> [options]",
    summary: "Search Bluesky posts with author, lang, domain, tag, and date filters",
    flags: [...COMMON, "sort", "since", "until", "author", "lang", "domain", "tag", "cursor", "max-items", "max-pages"],
  },
  feed: { usage: "feed <bsky-feed-url|at-uri> [options]", summary: "Fetch posts from a custom feed generator", flags: [...COMMON, "cursor", "max-items", "max-pages"] },
  "list-feed": { usage: "list-feed <list-at-uri> [options]", summary: "Fetch posts from a Bluesky list", flags: [...COMMON, "cursor", "max-items", "max-pages"] },
};

export async function runBlueskyCli(ctx: PlatformCliContext): Promise<number> {
  const resolved = resolvePlatformCommandHelp("bluesky", ctx, BSKY_HELP, BSKY_COMMANDS, BSKY_FLAG_HELP);
  if ("exitCode" in resolved) return resolved.exitCode;
  const { command, rest, allowed } = resolved;

  const { values: v, positionals: pos } = parseCommandArgs(rest, {
    ...SESSION_CLI_OPTIONS,
    ...DRY_RUN_CLI_OPTIONS,
    ...SYNC_CLI_OPTIONS,
    text: { type: "string" },
    "text-file": { type: "string" },
    lang: { type: "string", multiple: true },
    tag: { type: "string", multiple: true },
    image: { type: "string", multiple: true },
    alt: { type: "string", multiple: true },
    "raw-media": { type: "boolean" },
    sort: { type: "string" },
    since: { type: "string" },
    until: { type: "string" },
    author: { type: "string" },
    domain: { type: "string" },
  });
  rejectUnsupportedFlags(v as Record<string, unknown>, allowed, `bluesky ${command}`);
  if (command === "search" && v.lang && v.lang.length > 1) {
    throw new PubKitError("args.invalid", "bluesky search accepts at most one --lang filter.");
  }

  const sort = enumOpt(v.sort, "sort", ["top", "latest"] as const);
  const buildPostInput = async (): Promise<BlueskyPostInput> => ({
    text: await readTextOption(v.text, v["text-file"], ctx.signal),
    langs: v.lang,
    tags: v.tag,
    images: parseIndexedImages(v.image, v.alt, (path, alt) => ({ path, alt: alt ?? "" })),
    ...(v["raw-media"] ? { rawMedia: true } : {}),
  });

  if (command === "post" && v["dry-run"]) {
    rejectExtraPositionals(pos, 0, "bluesky post");
    const input = await buildPostInput();
    return runPostDryRun(input as unknown as Record<string, unknown>, validateBlueskyPost(input, { checkFiles: !v["no-file-check"] }), ctx);
  }
  if (command === "thread" && v["dry-run"]) {
    const items = await loadThreadFileItems<BlueskyPostInput>(pos, "bluesky thread", v["raw-media"]);
    return runThreadDryRun(items, (item) => validateBlueskyPost(item, { checkFiles: !v["no-file-check"] }), ctx);
  }
  if (command === "resolve") {
    const handle = requirePositional(pos, "bluesky resolve", "<handle>");
    const http = new HttpTransport({ defaultTimeoutMs: intOpt(v["timeout-ms"], "timeout-ms", { min: 1 }), logger: ctx.logger });
    ctx.writeStdout({ handle, did: await resolveHandleToDid(handle, http, PUBLIC_API_URL, ctx.signal) });
    return CLI_EXIT_CODES.SUCCESS;
  }

  const { credentials, sessionStore, timeoutMs } = await resolvePlatformClientConfig({
    platform: "bluesky",
    label: "Bluesky",
    envVar: "PUBKIT_BLUESKY_CREDENTIALS_FILE",
    loadCredentials: loadBlueskyCredentials,
    values: v as Record<string, unknown>,
    ctx,
    withSession: true,
  });
  const client = new BlueskyClient({ credentials, sessionStore, timeoutMs, logger: ctx.logger });

  switch (command) {
    case "identity":
      rejectExtraPositionals(pos, 0, "bluesky identity");
      ctx.writeStdout(await client.resolveIdentity(ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    case "post":
      rejectExtraPositionals(pos, 0, "bluesky post");
      ctx.writeStdout(await client.post(await buildPostInput(), ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    case "thread": {
      const receipt = await client.thread(await loadThreadFileItems<BlueskyPostInput>(pos, "bluesky thread", v["raw-media"]), { signal: ctx.signal });
      ctx.writeStdout(receipt);
      return exitCodeForThreadReceipt(receipt);
    }
    case "delete":
      ctx.writeStdout(await client.delete(requirePositional(pos, "bluesky delete", "<at-uri|rkey>"), ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    case "get":
      if (pos.length === 0) throw new PubKitError("args.invalid", "get requires at least one AT-URI.");
      ctx.writeStdout(await client.getPosts(pos, ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    case "sync": {
      rejectExtraPositionals(pos, 0, "bluesky sync");
      const result = await client.sync(parseStorage(v as Record<string, unknown>), {
        hydrateMetrics: v["hydrate-metrics"],
        ...parseSyncFlags(v as Record<string, unknown>, ctx.signal),
      });
      ctx.writeStdout(result);
      return result.itemErrors.length > 0 ? CLI_EXIT_CODES.PARTIAL_FAILURE : CLI_EXIT_CODES.SUCCESS;
    }
    case "refresh-metrics": {
      const result = await client.refreshMetrics(parseStorage(v as Record<string, unknown>), {
        uris: pos.length > 0 ? pos : undefined,
        recentDays: intOpt(v["recent-days"], "recent-days"),
        signal: ctx.signal,
      });
      ctx.writeStdout(result);
      return result.notFoundUris.length > 0 ? CLI_EXIT_CODES.PARTIAL_FAILURE : CLI_EXIT_CODES.SUCCESS;
    }
    case "search":
      ctx.writeStdout(await client.search(pos.join(" "), {
        sort,
        since: v.since,
        until: v.until,
        author: v.author,
        lang: v.lang?.[0],
        domain: v.domain,
        tags: v.tag,
        ...parsePaginationFlags(v as Record<string, unknown>, ctx.signal),
      }));
      return CLI_EXIT_CODES.SUCCESS;
    case "feed":
      ctx.writeStdout(await client.getFeed(requirePositional(pos, "bluesky feed", "<bsky-feed-url|at-uri>"), parsePaginationFlags(v as Record<string, unknown>, ctx.signal)));
      return CLI_EXIT_CODES.SUCCESS;
    default:
      ctx.writeStdout(await client.getListFeed(requirePositional(pos, "bluesky list-feed", "<list-at-uri>"), parsePaginationFlags(v as Record<string, unknown>, ctx.signal)));
      return CLI_EXIT_CODES.SUCCESS;
  }
}
