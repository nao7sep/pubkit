/**
 * Thin CLI adapter for `pubkit x <command> [options]`.
 */

import {
  SHARED_STORAGE_OPTIONS,
  STORAGE_FLAG_NAMES,
  enumOpt,
  exitCodeForThreadReceipt,
  intOpt,
  loadThreadFileItems,
  parseCommandArgs,
  parseStorage,
  readTextOption,
  rejectExtraPositionals,
  rejectUnsupportedFlags,
  resolvePlatformClientConfig,
  resolvePlatformCommandHelp,
  runThreadDryRun,
  type CommandHelpSpec,
} from "../../cli-shared.ts";
import type { PlatformCliContext } from "../../cli.ts";
import { loadXCredentials } from "../../core/credentials.ts";
import { CLI_EXIT_CODES, PubKitError } from "../../core/errors.ts";
import { XClient } from "./client.ts";
import type { XMediaInput, XPostInput, XReplySettings } from "./types.ts";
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
  "text-file": "--text-file <path|->         Read post text from UTF-8 file (or '-' for stdin)",
  image: "--image <path>               Attach a local image file (repeatable, up to 4)",
  alt: "--alt <text>                 Alt text matching each --image flag in order (repeatable)",
  "reply-to": "--reply-to <tweet-id>        Post as a reply to <tweet-id>",
  quote: "--quote <tweet-id>           Quote-post <tweet-id>",
  "reply-settings": "--reply-settings <mode>      following | mentionedUsers | verified | subscribers",
  "long-form": "--long-form                  Allow long-form Premium post length (>280 weighted chars)",
  "raw-media": "--raw-media                  Upload local image/video bytes untouched (skip sanitization & resize)",
  "include-media": "--include-media              Include attached media metadata/URLs",
  "user-id": "--user-id <id>               Target X numeric user ID (defaults to credentials/me)",
  "since-id": "--since-id <id>              Return tweets strictly newer than <id>",
  "since-time": "--since-time <iso-utc>       Start UTC ISO-8601 timestamp (inclusive)",
  "until-time": "--until-time <iso-utc>       End UTC ISO-8601 timestamp (exclusive)",
  archive: "--archive                    Use full-archive search (/2/tweets/search/all)",
  "sort-order": "--sort-order <mode>          recency | relevancy",
};

const X_COMMAND_HELP: Record<string, CommandHelpSpec> = {
  me: { usage: "me [options]", summary: "Fetch authenticated user profile" },
  post: { usage: "post [options]", summary: "Publish a single post (--dry-run validates without sending)" },
  thread: { usage: "thread <items.json> [options]", summary: "Publish a pre-validated self-reply thread from JSON file" },
  delete: { usage: "delete <tweet-id> [options]", summary: "Delete a post by numeric ID" },
  get: { usage: "get <tweet-id...> [options]", summary: "Fetch posts by ID (auto-batched in groups of 100)" },
  sync: { usage: "sync <--dir <root> | --posts-dir <path>> [options]", summary: "Idempotent Canonical JSON local sync with StorageLayout" },
  "refresh-metrics": { usage: "refresh-metrics <--dir <root> | --posts-dir <path>> [tweet-id...] [options]", summary: "Refresh volatile metrics on locally synced posts" },
  search: { usage: "search <query> [options]", summary: "Search recent (7d) or --archive posts" },
  "list-tweets": { usage: "list-tweets <list-id> [options]", summary: "Fetch posts from an X List" },
  "resolve-user": { usage: "resolve-user <username...> [options]", summary: "Resolve usernames to numeric IDs (auto-batched in groups of 100)" },
};

const COMMON_FLAGS = ["credentials", "timeout-ms"];

const ALLOWED_FLAGS: Record<string, ReadonlySet<string>> = {
  me: new Set(COMMON_FLAGS),
  post: new Set([...COMMON_FLAGS, "text", "text-file", "image", "alt", "reply-to", "quote", "reply-settings", "long-form", "raw-media", "dry-run", "no-file-check"]),
  thread: new Set([...COMMON_FLAGS, "raw-media", "dry-run", "no-file-check"]),
  delete: new Set(COMMON_FLAGS),
  get: new Set([...COMMON_FLAGS, "include-media"]),
  sync: new Set([...COMMON_FLAGS, ...STORAGE_FLAG_NAMES, "user-id", "since-id", "since-time", "until-time", "cursor", "full-sync", "refresh-existing", "no-download-media", "max-items", "max-pages"]),
  "refresh-metrics": new Set([...COMMON_FLAGS, ...STORAGE_FLAG_NAMES, "recent-days"]),
  search: new Set([...COMMON_FLAGS, "archive", "sort-order", "since-id", "since-time", "until-time", "cursor", "max-items", "max-pages", "include-media"]),
  "list-tweets": new Set([...COMMON_FLAGS, "cursor", "max-items", "max-pages", "include-media"]),
  "resolve-user": new Set(COMMON_FLAGS),
};

function parseMediaFlags(images: string[] | undefined, alts: string[] | undefined): XMediaInput[] | undefined {
  if (alts && alts.length > (images?.length ?? 0)) {
    throw new PubKitError("args.invalid", `Received ${alts.length} --alt flag(s) for only ${images?.length ?? 0} --image flag(s).`);
  }
  if (!images || images.length === 0) return undefined;
  return images.map((p, idx) => ({
    path: p,
    ...(alts?.[idx] ? { altText: alts[idx] } : {}),
  }));
}

export async function runXCli(ctx: PlatformCliContext): Promise<number> {
  const resolved = resolvePlatformCommandHelp("x", ctx, X_HELP, ALLOWED_FLAGS, X_COMMAND_HELP, X_FLAG_HELP);
  if ("exitCode" in resolved) return resolved.exitCode;
  const { command, rest, allowed } = resolved;

  const parsed = parseCommandArgs(rest, {
    credentials: { type: "string" },
    "timeout-ms": { type: "string" },
    text: { type: "string" },
    "text-file": { type: "string" },
    image: { type: "string", multiple: true },
    alt: { type: "string", multiple: true },
    "reply-to": { type: "string" },
    quote: { type: "string" },
    "reply-settings": { type: "string" },
    "long-form": { type: "boolean" },
    "raw-media": { type: "boolean" },
    "dry-run": { type: "boolean" },
    "no-file-check": { type: "boolean" },
    "user-id": { type: "string" },
    "since-id": { type: "string" },
    "since-time": { type: "string" },
    "until-time": { type: "string" },
    cursor: { type: "string" },
    "max-items": { type: "string" },
    "max-pages": { type: "string" },
    "include-media": { type: "boolean" },
    archive: { type: "boolean" },
    "sort-order": { type: "string" },
    ...SHARED_STORAGE_OPTIONS,
    "full-sync": { type: "boolean" },
    "refresh-existing": { type: "boolean" },
    "no-download-media": { type: "boolean" },
    "recent-days": { type: "string" },
  });

  const v = parsed.values;
  const pos = parsed.positionals;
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
    media: parseMediaFlags(v.image, v.alt),
    replyToId: v["reply-to"],
    quoteTweetId: v.quote,
    replySettings,
    longForm: v["long-form"],
    ...(v["raw-media"] ? { rawMedia: true } : {}),
  });

  if (command === "post" && v["dry-run"]) {
    rejectExtraPositionals(pos, 0, "x post");
    const input = await buildPostInput();
    const check = validateXPost(input, { checkFiles: !v["no-file-check"] });
    ctx.writeStdout({ dryRun: true, validation: check, input: { ...input, text: check.normalizedText } });
    return check.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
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
      const items = await loadThreadFileItems<XPostInput>(pos, "x thread", v["raw-media"]);
      const receipt = await client.thread(items, { signal: ctx.signal });
      ctx.writeStdout(receipt);
      return exitCodeForThreadReceipt(receipt);
    }
    case "delete": {
      rejectExtraPositionals(pos, 1, "x delete");
      if (!pos[0]) throw new PubKitError("args.invalid", "delete requires <tweet-id>.");
      const res = await client.delete(pos[0], ctx.signal);
      ctx.writeStdout(res);
      return res.deleted ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.RUNTIME_ERROR;
    }
    case "get": {
      if (pos.length === 0) throw new PubKitError("args.invalid", "get requires at least one <tweet-id>.");
      ctx.writeStdout(await client.getTweets(pos, { includeMedia: v["include-media"], signal: ctx.signal }));
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "sync": {
      rejectExtraPositionals(pos, 0, "x sync");
      const storage = parseStorage(v as Record<string, unknown>);
      const result = await client.sync(storage, {
        userId: v["user-id"],
        sinceId: v["since-id"],
        sinceTime: v["since-time"],
        untilTime: v["until-time"],
        cursor: v.cursor,
        fullSync: v["full-sync"],
        refreshExisting: v["refresh-existing"],
        downloadMedia: v["no-download-media"] ? false : undefined,
        maxItems: intOpt(v["max-items"], "max-items", { min: 1 }),
        maxPages: intOpt(v["max-pages"], "max-pages", { min: 1 }),
        signal: ctx.signal,
      });
      ctx.writeStdout(result);
      return result.itemErrors.length > 0 ? CLI_EXIT_CODES.PARTIAL_FAILURE : CLI_EXIT_CODES.SUCCESS;
    }
    case "refresh-metrics": {
      const storage = parseStorage(v as Record<string, unknown>);
      const result = await client.refreshMetrics(storage, {
        ids: pos.length > 0 ? pos : undefined,
        recentDays: intOpt(v["recent-days"], "recent-days"),
        signal: ctx.signal,
      });
      ctx.writeStdout(result);
      return result.notFoundIds.length > 0 || result.errors.length > 0
        ? CLI_EXIT_CODES.PARTIAL_FAILURE
        : CLI_EXIT_CODES.SUCCESS;
    }
    case "search": {
      ctx.writeStdout(
        await client.search(pos.join(" ").trim(), {
          archive: v.archive,
          sortOrder,
          sinceId: v["since-id"],
          sinceTime: v["since-time"],
          untilTime: v["until-time"],
          cursor: v.cursor,
          maxItems: intOpt(v["max-items"], "max-items", { min: 1 }),
          maxPages: intOpt(v["max-pages"], "max-pages", { min: 1 }),
          includeMedia: v["include-media"],
          signal: ctx.signal,
        }),
      );
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "list-tweets": {
      rejectExtraPositionals(pos, 1, "x list-tweets");
      if (!pos[0]) throw new PubKitError("args.invalid", "list-tweets requires <list-id>.");
      ctx.writeStdout(
        await client.getListTweets(pos[0], {
          cursor: v.cursor,
          maxItems: intOpt(v["max-items"], "max-items", { min: 1 }),
          maxPages: intOpt(v["max-pages"], "max-pages", { min: 1 }),
          includeMedia: v["include-media"],
          signal: ctx.signal,
        }),
      );
      return CLI_EXIT_CODES.SUCCESS;
    }
    default: {
      // "resolve-user"
      if (pos.length === 0) throw new PubKitError("args.invalid", "resolve-user requires at least one username.");
      ctx.writeStdout(await client.resolveUsers(pos, ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    }
  }
}
