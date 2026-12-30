/**
 * Thin CLI adapter for `pubkit x <command> [options]`.
 */

import {
  COMMON_CLI_OPTIONS,
  DRY_RUN_CLI_OPTIONS,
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
import { loadXCredentials } from "../../core/credentials.ts";
import { CLI_EXIT_CODES, PubKitError } from "../../core/errors.ts";
import { XClient } from "./client.ts";
import type { XPostInput, XReplySettings } from "./types.ts";
import { validateXPost } from "./validate.ts";

const X_HELP = `PubKit X API v2 commands

Usage:
  pubkit x <command> [options]

Commands:
  me                  Fetch authenticated user profile
  post                Publish a single post (--dry-run validates without sending)
  thread <items.json> Publish a pre-validated self-reply thread from JSON file
  delete <id>         Delete a post by ID
  get <id...>         Fetch posts by ID (auto-batched in groups of 100)
  sync                Idempotent Canonical JSON local sync with StorageLayout
  refresh-metrics     Refresh volatile metrics on locally synced posts
  search <query>      Search recent (7d) or --archive posts
  list-tweets <id>    Fetch posts from an X List
  resolve-user <u...> Resolve usernames to IDs (auto-batched in groups of 100)

Common options:
  --credentials <path>   Path to pubkit/x-credentials@1 JSON (or PUBKIT_X_CREDENTIALS_FILE)
  --timeout-ms <ms>      Per-request timeout in milliseconds

Run "pubkit x <command> --help" for command-specific options.
`;

const X_FLAG_HELP: Record<string, string> = {
  credentials: "--credentials <path>         Path to pubkit/x-credentials@1 JSON (or PUBKIT_X_CREDENTIALS_FILE)",
  text: "--text <string>              Post text content",
  "reply-to": "--reply-to <tweet-id>        Post as a reply to <tweet-id>",
  quote: "--quote <tweet-id>           Quote-post <tweet-id>",
  "reply-settings": "--reply-settings <mode>      following | mentionedUsers | verified | subscribers",
  "long-form": "--long-form                  Allow long-form Premium post length (>280 weighted chars)",
  "include-media": "--include-media              Include attached media metadata/URLs",
  "user-id": "--user-id <id>               Target X numeric user ID (defaults to credentials/me)",
  "since-id": "--since-id <id>              Return tweets strictly newer than <id>",
  "since-time": "--since-time <iso-utc>       Start UTC ISO-8601 timestamp (inclusive)",
  "until-time": "--until-time <iso-utc>       End UTC ISO-8601 timestamp (exclusive)",
  archive: "--archive                    Use full-archive search (/2/tweets/search/all)",
  "sort-order": "--sort-order <mode>          recency | relevancy",
};

const COMMON = ["credentials", "timeout-ms"];
const X_COMMANDS: Record<string, CommandSpec> = {
  me: { usage: "me [options]", summary: "Fetch authenticated user profile", flags: COMMON },
  post: {
    usage: "post [options]",
    summary: "Publish a single post (--dry-run validates without sending)",
    flags: [...COMMON, "text", "text-file", "image", "alt", "reply-to", "quote", "reply-settings", "long-form", "raw-media", "dry-run", "no-file-check"],
  },
  thread: { usage: "thread <items.json> [options]", summary: "Publish a pre-validated self-reply thread from JSON file", flags: [...COMMON, "raw-media", "dry-run", "no-file-check"] },
  delete: { usage: "delete <tweet-id> [options]", summary: "Delete a post by numeric ID", flags: COMMON },
  get: { usage: "get <tweet-id...> [options]", summary: "Fetch posts by ID (auto-batched in groups of 100)", flags: [...COMMON, "include-media"] },
  sync: {
    usage: "sync <--dir <root> | --posts-dir <path>> [options]",
    summary: "Idempotent Canonical JSON local sync with StorageLayout",
    flags: [...COMMON, ...SYNC_FLAG_NAMES, "user-id", "since-id", "since-time", "until-time"],
  },
  "refresh-metrics": {
    usage: "refresh-metrics <--dir <root> | --posts-dir <path>> [tweet-id...] [options]",
    summary: "Refresh volatile metrics on locally synced posts",
    flags: [...COMMON, ...STORAGE_FLAG_NAMES, "recent-days"],
  },
  search: {
    usage: "search <query> [options]",
    summary: "Search recent (7d) or --archive posts",
    flags: [...COMMON, "archive", "sort-order", "since-id", "since-time", "until-time", "cursor", "max-items", "max-pages", "include-media"],
  },
  "list-tweets": {
    usage: "list-tweets <list-id> [options]",
    summary: "Fetch posts from an X List",
    flags: [...COMMON, "cursor", "max-items", "max-pages", "include-media"],
  },
  "resolve-user": { usage: "resolve-user <username...> [options]", summary: "Resolve usernames to numeric IDs (auto-batched in groups of 100)", flags: COMMON },
};

export async function runXCli(ctx: PlatformCliContext): Promise<number> {
  const resolved = resolvePlatformCommandHelp("x", ctx, X_HELP, X_COMMANDS, X_FLAG_HELP);
  if ("exitCode" in resolved) return resolved.exitCode;
  const { command, rest, allowed } = resolved;

  const { values: v, positionals: pos } = parseCommandArgs(rest, {
    ...COMMON_CLI_OPTIONS,
    ...DRY_RUN_CLI_OPTIONS,
    ...SYNC_CLI_OPTIONS,
    text: { type: "string" },
    "text-file": { type: "string" },
    image: { type: "string", multiple: true },
    alt: { type: "string", multiple: true },
    "reply-to": { type: "string" },
    quote: { type: "string" },
    "reply-settings": { type: "string" },
    "long-form": { type: "boolean" },
    "raw-media": { type: "boolean" },
    "user-id": { type: "string" },
    "since-id": { type: "string" },
    "since-time": { type: "string" },
    "until-time": { type: "string" },
    "include-media": { type: "boolean" },
    archive: { type: "boolean" },
    "sort-order": { type: "string" },
  });
  rejectUnsupportedFlags(v as Record<string, unknown>, allowed, `x ${command}`);

  const replySettings = enumOpt(v["reply-settings"], "reply-settings", [
    "following",
    "mentionedUsers",
    "verified",
    "subscribers",
  ] as const) as XReplySettings | undefined;
  const sortOrder = enumOpt(v["sort-order"], "sort-order", ["recency", "relevancy"] as const);

  const buildPostInput = async (): Promise<XPostInput> => ({
    text: await readTextOption(v.text, v["text-file"], ctx.signal),
    media: parseIndexedImages(v.image, v.alt, (path, altText) => ({ path, ...(altText ? { altText } : {}) })),
    replyToId: v["reply-to"],
    quoteTweetId: v.quote,
    replySettings,
    longForm: v["long-form"],
    ...(v["raw-media"] ? { rawMedia: true } : {}),
  });

  if (command === "post" && v["dry-run"]) {
    rejectExtraPositionals(pos, 0, "x post");
    const input = await buildPostInput();
    return runPostDryRun(input as unknown as Record<string, unknown>, validateXPost(input, { checkFiles: !v["no-file-check"] }), ctx);
  }
  if (command === "thread" && v["dry-run"]) {
    const items = await loadThreadFileItems<XPostInput>(pos, "x thread", v["raw-media"]);
    return runThreadDryRun(items, (item) => validateXPost(item, { checkFiles: !v["no-file-check"] }), ctx);
  }

  const { credentials, timeoutMs } = await resolvePlatformClientConfig({
    platform: "x",
    label: "X",
    envVar: "PUBKIT_X_CREDENTIALS_FILE",
    loadCredentials: loadXCredentials,
    values: v as Record<string, unknown>,
    ctx,
  });
  const client = new XClient({ credentials, timeoutMs, logger: ctx.logger });

  switch (command) {
    case "me":
      rejectExtraPositionals(pos, 0, "x me");
      ctx.writeStdout(await client.getMe(ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    case "post":
      rejectExtraPositionals(pos, 0, "x post");
      ctx.writeStdout(await client.post(await buildPostInput(), ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    case "thread": {
      const receipt = await client.thread(await loadThreadFileItems<XPostInput>(pos, "x thread", v["raw-media"]), { signal: ctx.signal });
      ctx.writeStdout(receipt);
      return exitCodeForThreadReceipt(receipt);
    }
    case "delete": {
      const res = await client.delete(requirePositional(pos, "x delete", "<tweet-id>"), ctx.signal);
      ctx.writeStdout(res);
      return res.deleted ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.RUNTIME_ERROR;
    }
    case "get":
      if (pos.length === 0) throw new PubKitError("args.invalid", "get requires at least one <tweet-id>.");
      ctx.writeStdout(await client.getTweets(pos, { includeMedia: v["include-media"], signal: ctx.signal }));
      return CLI_EXIT_CODES.SUCCESS;
    case "sync": {
      rejectExtraPositionals(pos, 0, "x sync");
      const result = await client.sync(parseStorage(v as Record<string, unknown>), {
        userId: v["user-id"],
        sinceId: v["since-id"],
        sinceTime: v["since-time"],
        untilTime: v["until-time"],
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
      return result.notFoundIds.length > 0 || result.errors.length > 0
        ? CLI_EXIT_CODES.PARTIAL_FAILURE
        : CLI_EXIT_CODES.SUCCESS;
    }
    case "search":
      ctx.writeStdout(await client.search(pos.join(" ").trim(), {
        archive: v.archive,
        sortOrder,
        sinceId: v["since-id"],
        sinceTime: v["since-time"],
        untilTime: v["until-time"],
        includeMedia: v["include-media"],
        ...parsePaginationFlags(v as Record<string, unknown>, ctx.signal),
      }));
      return CLI_EXIT_CODES.SUCCESS;
    case "list-tweets":
      ctx.writeStdout(await client.getListTweets(requirePositional(pos, "x list-tweets", "<list-id>"), {
        includeMedia: v["include-media"],
        ...parsePaginationFlags(v as Record<string, unknown>, ctx.signal),
      }));
      return CLI_EXIT_CODES.SUCCESS;
    default:
      if (pos.length === 0) throw new PubKitError("args.invalid", "resolve-user requires at least one username.");
      ctx.writeStdout(await client.resolveUsers(pos, ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
  }
}
