/**
 * Thin CLI adapter for `pubkit threads <command> [options]`.
 */

import {
  SESSION_CLI_OPTIONS,
  STORAGE_FLAG_NAMES,
  SYNC_CLI_OPTIONS,
  SYNC_FLAG_NAMES,
  enumOpt,
  exitCodeForThreadReceipt,
  intOpt,
  loadThreadFileItems,
  parseCommandArgs,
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
import { loadThreadsCredentials } from "../../core/credentials.ts";
import { CLI_EXIT_CODES } from "../../core/errors.ts";
import { ThreadsClient } from "./client.ts";
import type { ThreadsPostInput, ThreadsReplyControl } from "./types.ts";
import { validateThreadsPost } from "./validate.ts";

const THREADS_HELP = `PubKit Meta Threads API commands

Usage:
  pubkit threads <command> [options]

Commands:
  me                     Fetch authenticated Threads profile
  post                   Publish a post (--dry-run validates without sending)
  thread <items.json>    Publish a pre-validated reply chain from JSON file
  delete <id>            Delete a Threads post (100/24h quota)
  sync                   Idempotent Canonical JSON sync (posts + replies) + media archival
  refresh-metrics        Refresh post insights (saves is always null/unsupported)
  account-insights       Fetch account-level insights
  search <query>         Keyword/tag search with media-type and date filters
  profile <username>     Lookup public profile (>=100 followers)

Common options:
  --credentials <path>   Path to pubkit/threads-credentials@1 JSON (or PUBKIT_THREADS_CREDENTIALS_FILE)
  --session-file <path>  Optional atomic session cache for proactive >=24h/<60d token refresh

Run "pubkit threads <command> --help" for command-specific options.
`;

const THREADS_FLAG_HELP: Record<string, string> = {
  credentials: "--credentials <path>         Path to pubkit/threads-credentials@1 JSON (or PUBKIT_THREADS_CREDENTIALS_FILE)",
  "session-file": "--session-file <path>        Token cache file for proactive 60d refresh (0600)",
  text: "--text <string>              Post text content (<=500 weighted chars)",
  "image-url": "--image-url <https-url>      Public HTTPS image URL to attach",
  "video-url": "--video-url <https-url>      Public HTTPS video URL to attach",
  "alt-text": "--alt-text <text>            Alt text for attached image or video",
  "link-attachment": "--link-attachment <url>      Link preview card URL (text-only posts)",
  "topic-tag": "--topic-tag <tag>            Single Threads topic tag (1-50 chars, no '.' or '&')",
  "reply-to": "--reply-to <media-id>        Post as a reply to <media-id>",
  "quote-post": "--quote-post <media-id>      Quote-post <media-id>",
  "reply-control": "--reply-control <mode>       everyone | accounts_you_follow | mentioned_only | parent_post_author_only | followers_only",
  "no-replies": "--no-replies                 Sync top-level posts only (skip own replies)",
  since: "--since <iso-utc|unix>       Start timestamp filter",
  until: "--until <iso-utc|unix>       End timestamp filter",
  "search-type": "--search-type <TOP|RECENT>   Search ranking mode",
  "search-mode": "--search-mode <KEYWORD|TAG>  Search by keyword or topic tag",
  "media-type": "--media-type <TEXT|IMAGE|VIDEO> Filter search results by media type",
};

const COMMON = ["credentials", "session-file", "timeout-ms"];
const THREADS_COMMANDS: Record<string, CommandSpec> = {
  me: { usage: "me [options]", summary: "Fetch authenticated Threads profile", flags: COMMON },
  post: {
    usage: "post [options]",
    summary: "Publish a single post (--dry-run validates without sending)",
    flags: [...COMMON, "text", "text-file", "image-url", "video-url", "alt-text", "link-attachment", "topic-tag", "reply-to", "quote-post", "reply-control", "dry-run"],
  },
  thread: { usage: "thread <items.json> [options]", summary: "Publish a pre-validated reply chain from JSON file", flags: [...COMMON, "dry-run"] },
  delete: { usage: "delete <media-id> [options]", summary: "Delete a Threads post (100/24h quota)", flags: COMMON },
  sync: {
    usage: "sync <--dir <root> | --posts-dir <path>> [options]",
    summary: "Idempotent Canonical JSON sync (posts + replies) + media archival",
    flags: [...COMMON, ...SYNC_FLAG_NAMES, "no-replies", "since", "until", "hydrate-metrics"],
  },
  "refresh-metrics": {
    usage: "refresh-metrics <--dir <root> | --posts-dir <path>> [media-id...] [options]",
    summary: "Refresh post insights (saves is always null/unsupported)",
    flags: [...COMMON, ...STORAGE_FLAG_NAMES, "recent-days"],
  },
  "account-insights": { usage: "account-insights [options]", summary: "Fetch account-level Threads insights", flags: [...COMMON, "since", "until"] },
  search: { usage: "search <query> [options]", summary: "Keyword/tag search with media-type and date filters", flags: [...COMMON, "search-type", "search-mode", "media-type", "since", "until", "max-items", "max-pages"] },
  profile: { usage: "profile <username> [options]", summary: "Lookup a public profile (>=100 followers)", flags: COMMON },
};

export async function runThreadsCli(ctx: PlatformCliContext): Promise<number> {
  const resolved = resolvePlatformCommandHelp("threads", ctx, THREADS_HELP, THREADS_COMMANDS, THREADS_FLAG_HELP);
  if ("exitCode" in resolved) return resolved.exitCode;
  const { command, rest, allowed } = resolved;

  const { values: v, positionals: pos } = parseCommandArgs(rest, {
    ...SESSION_CLI_OPTIONS,
    ...SYNC_CLI_OPTIONS,
    text: { type: "string" },
    "text-file": { type: "string" },
    "image-url": { type: "string" },
    "video-url": { type: "string" },
    "alt-text": { type: "string" },
    "link-attachment": { type: "string" },
    "topic-tag": { type: "string" },
    "reply-to": { type: "string" },
    "quote-post": { type: "string" },
    "reply-control": { type: "string" },
    "dry-run": { type: "boolean" },
    "no-replies": { type: "boolean" },
    since: { type: "string" },
    until: { type: "string" },
    "search-type": { type: "string" },
    "search-mode": { type: "string" },
    "media-type": { type: "string" },
  });
  rejectUnsupportedFlags(v as Record<string, unknown>, allowed, `threads ${command}`);

  const replyControl = enumOpt(v["reply-control"], "reply-control", [
    "everyone",
    "accounts_you_follow",
    "mentioned_only",
    "parent_post_author_only",
    "followers_only",
  ] as const) as ThreadsReplyControl | undefined;
  const searchType = enumOpt(v["search-type"], "search-type", ["TOP", "RECENT"] as const);
  const searchMode = enumOpt(v["search-mode"], "search-mode", ["KEYWORD", "TAG"] as const);
  const mediaType = enumOpt(v["media-type"], "media-type", ["TEXT", "IMAGE", "VIDEO"] as const);

  const buildPostInput = async (): Promise<ThreadsPostInput> => ({
    text: await readTextOption(v.text, v["text-file"], ctx.signal),
    imageUrl: v["image-url"],
    videoUrl: v["video-url"],
    altText: v["alt-text"],
    linkAttachment: v["link-attachment"],
    topicTag: v["topic-tag"],
    replyToId: v["reply-to"],
    quotePostId: v["quote-post"],
    replyControl,
  });

  if (command === "post" && v["dry-run"]) {
    rejectExtraPositionals(pos, 0, "threads post");
    const input = await buildPostInput();
    return runPostDryRun(input as unknown as Record<string, unknown>, validateThreadsPost(input), ctx);
  }
  if (command === "thread" && v["dry-run"]) {
    const items = await loadThreadFileItems<ThreadsPostInput>(pos, "threads thread");
    return runThreadDryRun(items, (item) => validateThreadsPost(item), ctx);
  }

  const { credentials, sessionStore, timeoutMs } = await resolvePlatformClientConfig({
    platform: "threads",
    label: "Threads",
    envVar: "PUBKIT_THREADS_CREDENTIALS_FILE",
    loadCredentials: loadThreadsCredentials,
    values: v as Record<string, unknown>,
    ctx,
    withSession: true,
  });
  const client = new ThreadsClient({
    credentials,
    sessionStore,
    timeoutMs,
    logger: ctx.logger,
    onWarn: (w) => ctx.writeStderr(`Warning: ${w}`),
  });

  switch (command) {
    case "me":
      rejectExtraPositionals(pos, 0, "threads me");
      ctx.writeStdout(await client.getMe(ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    case "post":
      rejectExtraPositionals(pos, 0, "threads post");
      ctx.writeStdout(await client.post(await buildPostInput(), ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    case "thread": {
      const receipt = await client.thread(await loadThreadFileItems<ThreadsPostInput>(pos, "threads thread"), { signal: ctx.signal });
      ctx.writeStdout(receipt);
      return exitCodeForThreadReceipt(receipt);
    }
    case "delete": {
      const res = await client.delete(requirePositional(pos, "threads delete", "<media-id>"), ctx.signal);
      ctx.writeStdout(res);
      return res.deleted ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.RUNTIME_ERROR;
    }
    case "sync": {
      rejectExtraPositionals(pos, 0, "threads sync");
      const result = await client.sync(parseStorage(v as Record<string, unknown>), {
        includeReplies: !v["no-replies"],
        since: v.since,
        until: v.until,
        hydrateMetrics: v["hydrate-metrics"],
        ...parseSyncFlags(v as Record<string, unknown>, ctx.signal),
      });
      ctx.writeStdout(result);
      return result.itemErrors.length > 0 ? CLI_EXIT_CODES.PARTIAL_FAILURE : CLI_EXIT_CODES.SUCCESS;
    }
    case "refresh-metrics": {
      const result = await client.refreshMetrics(parseStorage(v as Record<string, unknown>), {
        ids: pos.length > 0 ? pos : undefined,
        recentDays: intOpt(v["recent-days"], "recent-days"),
        signal: ctx.signal,
      });
      ctx.writeStdout(result);
      return result.failedIds.length > 0 ? CLI_EXIT_CODES.PARTIAL_FAILURE : CLI_EXIT_CODES.SUCCESS;
    }
    case "account-insights":
      rejectExtraPositionals(pos, 0, "threads account-insights");
      ctx.writeStdout(await client.getAccountInsights({ since: v.since, until: v.until, signal: ctx.signal }));
      return CLI_EXIT_CODES.SUCCESS;
    case "search":
      ctx.writeStdout(await client.search(pos.join(" "), {
        searchType,
        searchMode,
        mediaType,
        since: v.since,
        until: v.until,
        maxItems: intOpt(v["max-items"], "max-items", { min: 1 }),
        maxPages: intOpt(v["max-pages"], "max-pages", { min: 1 }),
        signal: ctx.signal,
      }));
      return CLI_EXIT_CODES.SUCCESS;
    default:
      ctx.writeStdout(await client.lookupProfile(requirePositional(pos, "threads profile", "<username>"), ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
  }
}
