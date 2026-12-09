/**
 * Thin CLI adapter for `pubkit threads <command> [options]`.
 */

import {
  CLI_EXIT_CODES,
  PubKitError,
  SessionStore,
  collectCredentialSecrets,
  loadThreadsCredentials,
} from "../../core/index.ts";
import {
  SHARED_STORAGE_OPTIONS,
  enumOpt,
  exitCodeForThreadReceipt,
  formatCommandHelp,
  intOpt,
  loadJsonFile,
  parseCommandArgs,
  parseDownloadMediaFlag,
  parseStorage,
  readTextOption,
  rejectExtraPositionals,
  rejectUnsupportedFlags,
  type CommandHelpSpec,
} from "../../cli-shared.ts";
import type { PlatformCliContext } from "../../cli.ts";
import { ThreadsClient } from "./client.ts";
import type { ThreadsPostInput, ThreadsReplyControl } from "./types.ts";
import { validateThreadsPost } from "./validate.ts";

const THREADS_HELP = `PubKit Meta Threads API commands

Usage:
  pubkit threads <command> [options]

Commands:
  validate               Validate length (emoji UTF-8 bytes), links (<=5), and topic_tag offline
  me                     Fetch authenticated Threads profile
  post                   Publish a post (--dry-run validates without sending)
  thread                 Publish a pre-validated reply chain from JSON file
  delete <id>            Delete a Threads post (100/24h quota)
  sync                   Idempotent Canonical JSON sync (posts + replies) + media archival
  refresh-metrics        Refresh post insights (saves is always null/unsupported)
  account-insights       Fetch account-level insights
  search <query>         Keyword/tag search with media-type and date filters
  profile <username>     Lookup public profile (>=100 followers)

Common options:
  --credentials <path>   Path to pubkit/threads-credentials@1 JSON (or PUBKIT_THREADS_CREDENTIALS_FILE)
  --session-file <path>  Optional lock-protected session cache for proactive >=24h/<60d token refresh

Run "pubkit threads <command> --help" for command-specific options.
`;

const THREADS_FLAG_HELP: Record<string, string> = {
  credentials: "--credentials <path>         Path to pubkit/threads-credentials@1 JSON (or PUBKIT_THREADS_CREDENTIALS_FILE)",
  "session-file": "--session-file <path>        Lock-protected token cache file for proactive 60d refresh (0600)",
  text: "--text <string>              Post text content (<=500 weighted chars)",
  "text-file": "--text-file <path|->         Read post text from UTF-8 file (or '-' for stdin)",
  "image-url": "--image-url <https-url>      Public HTTPS image URL to attach",
  "video-url": "--video-url <https-url>      Public HTTPS video URL to attach",
  "alt-text": "--alt-text <text>            Alt text for attached image or video",
  "link-attachment": "--link-attachment <url>      Link preview card URL (text-only posts)",
  "topic-tag": "--topic-tag <tag>            Single Threads topic tag (1-50 chars, no '.' or '&')",
  "reply-to": "--reply-to <media-id>        Post as a reply to <media-id>",
  "quote-post": "--quote-post <media-id>      Quote-post <media-id>",
  "reply-control": "--reply-control <mode>       everyone | accounts_you_follow | mentioned_only | parent_post_author_only | followers_only",
  file: "--file <items.json>          Path to JSON array of ThreadsPostInput items for thread",
  "no-replies": "--no-replies                 Sync top-level posts only (skip own replies)",
  since: "--since <iso-utc|unix>       Start timestamp filter",
  until: "--until <iso-utc|unix>       End timestamp filter",
  "search-type": "--search-type <TOP|RECENT>   Search ranking mode",
  "search-mode": "--search-mode <KEYWORD|TAG>  Search by keyword or topic tag",
  "media-type": "--media-type <TEXT|IMAGE|VIDEO> Filter search results by media type",
};

const THREADS_COMMAND_HELP: Record<string, CommandHelpSpec> = {
  validate: { usage: "validate [options]", summary: "Validate length (emoji UTF-8 bytes), links (<=5), and topic_tag offline" },
  me: { usage: "me [options]", summary: "Fetch authenticated Threads profile" },
  post: { usage: "post [options]", summary: "Publish a single post (--dry-run validates without sending)" },
  thread: { usage: "thread [--file <items.json> | <items.json>] [options]", summary: "Publish a pre-validated reply chain from JSON file" },
  delete: { usage: "delete <media-id> [options]", summary: "Delete a Threads post (100/24h quota)" },
  sync: { usage: "sync <--dir <root> | --posts-dir <path>> [options]", summary: "Idempotent Canonical JSON sync (posts + replies) + media archival" },
  "refresh-metrics": { usage: "refresh-metrics <--dir <root> | --posts-dir <path>> [media-id...] [options]", summary: "Refresh post insights (saves is always null/unsupported)" },
  "account-insights": { usage: "account-insights [options]", summary: "Fetch account-level Threads insights" },
  search: { usage: "search <query> [options]", summary: "Keyword/tag search with media-type and date filters" },
  profile: { usage: "profile <username> [options]", summary: "Lookup a public profile (>=100 followers)" },
};

const COMMON_FLAGS = ["credentials", "session-file", "timeout-ms"];
const STORAGE_FLAGS = ["dir", "posts-dir", "metadata-dir", "state-file", "media-dir", "images-dir", "videos-dir", "grouping"];
const POST_FLAGS = ["text", "text-file", "image-url", "video-url", "alt-text", "link-attachment", "topic-tag", "reply-to", "quote-post", "reply-control"];

const ALLOWED_FLAGS: Record<string, ReadonlySet<string>> = {
  validate: new Set(POST_FLAGS),
  me: new Set(COMMON_FLAGS),
  post: new Set([...COMMON_FLAGS, ...POST_FLAGS, "dry-run"]),
  thread: new Set([...COMMON_FLAGS, "file", "delay-ms", "dry-run"]),
  delete: new Set(COMMON_FLAGS),
  sync: new Set([...COMMON_FLAGS, ...STORAGE_FLAGS, "no-replies", "since", "until", "full-sync", "refresh-existing", "download-media", "no-download-media", "hydrate-metrics", "max-items", "max-pages"]),
  "refresh-metrics": new Set([...COMMON_FLAGS, ...STORAGE_FLAGS, "recent-days"]),
  "account-insights": new Set([...COMMON_FLAGS, "since", "until"]),
  search: new Set([...COMMON_FLAGS, "search-type", "search-mode", "media-type", "since", "until", "max-items", "max-pages"]),
  profile: new Set(COMMON_FLAGS),
};

async function buildClient(values: Record<string, unknown>, ctx: PlatformCliContext): Promise<ThreadsClient> {
  const credPath =
    (typeof values["credentials"] === "string" ? values["credentials"] : undefined) ??
    process.env["PUBKIT_THREADS_CREDENTIALS_FILE"];
  if (!credPath) {
    throw new PubKitError(
      "auth.missing",
      "Threads credentials file required: pass --credentials <path> or set PUBKIT_THREADS_CREDENTIALS_FILE.",
    );
  }
  const credentials = await loadThreadsCredentials(credPath, (w) => ctx.writeStderr(`Warning: ${w}`));
  ctx.logger.addSecrets(collectCredentialSecrets(credentials));
  const sessionFile = typeof values["session-file"] === "string" ? values["session-file"] : undefined;
  const sessionStore = sessionFile
    ? new SessionStore({
        platform: "threads",
        sessionFile,
        onWarn: (w) => ctx.writeStderr(`Warning: ${w}`),
      })
    : undefined;
  const timeoutMs = intOpt(
    typeof values["timeout-ms"] === "string" ? values["timeout-ms"] : undefined,
    "timeout-ms",
    { min: 1 },
  );
  return new ThreadsClient({ credentials, sessionStore, timeoutMs, logger: ctx.logger });
}

export async function runThreadsCli(ctx: PlatformCliContext): Promise<number> {
  const [command, ...rest] = ctx.args;
  if (!command || command === "-h" || command === "--help") {
    ctx.writeStderr(THREADS_HELP.trimEnd());
    return command ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  const allowed = Object.hasOwn(ALLOWED_FLAGS, command) ? ALLOWED_FLAGS[command] : undefined;
  if (!allowed) {
    throw new PubKitError("args.invalid", `Unknown threads command "${command}". Run "pubkit threads --help".`);
  }

  if (rest.includes("-h") || rest.includes("--help")) {
    ctx.writeStderr(formatCommandHelp("threads", command, THREADS_COMMAND_HELP[command]!, allowed, THREADS_FLAG_HELP));
    return CLI_EXIT_CODES.SUCCESS;
  }

  const parsed = parseCommandArgs(rest, {
    credentials: { type: "string" },
    "session-file": { type: "string" },
    "timeout-ms": { type: "string" },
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
    file: { type: "string" },
    "delay-ms": { type: "string" },
    "no-replies": { type: "boolean" },
    since: { type: "string" },
    until: { type: "string" },
    "max-items": { type: "string" },
    "max-pages": { type: "string" },
    "search-type": { type: "string" },
    "search-mode": { type: "string" },
    "media-type": { type: "string" },
    ...SHARED_STORAGE_OPTIONS,
    "full-sync": { type: "boolean" },
    "refresh-existing": { type: "boolean" },
    "download-media": { type: "boolean" },
    "no-download-media": { type: "boolean" },
    "hydrate-metrics": { type: "boolean" },
    "recent-days": { type: "string" },
  });

  const v = parsed.values;
  const pos = parsed.positionals;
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

  if (command === "validate") {
    rejectExtraPositionals(pos, 0, "threads validate");
    const res = validateThreadsPost(await buildPostInput());
    ctx.writeStdout(res);
    return res.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  if (command === "post" && v["dry-run"]) {
    rejectExtraPositionals(pos, 0, "threads post");
    const input = await buildPostInput();
    const check = validateThreadsPost(input);
    ctx.writeStdout({ dryRun: true, validation: check, input: { ...input, text: check.normalizedText } });
    return check.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  if (command === "thread" && v["dry-run"]) {
    rejectExtraPositionals(pos, v.file ? 0 : 1, "threads thread");
    const threadFile = v.file ?? pos[0];
    if (!threadFile) throw new PubKitError("args.invalid", "thread requires --file <items.json>.");
    const items = await loadJsonFile(threadFile);
    if (!Array.isArray(items) || items.length === 0) {
      throw new PubKitError("args.invalid", "Thread file must be a non-empty JSON array.");
    }
    const check = new ThreadsClient({
      credentials: { format: "pubkit/threads-credentials@1", auth: { accessToken: "dry-run" } },
    }).validateThread(items as ThreadsPostInput[]);
    ctx.writeStdout({ dryRun: true, ...check });
    return check.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  const client = await buildClient(v as Record<string, unknown>, ctx);
  switch (command) {
    case "me":
      rejectExtraPositionals(pos, 0, "threads me");
      ctx.writeStdout(await client.getMe(ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    case "post": {
      rejectExtraPositionals(pos, 0, "threads post");
      ctx.writeStdout(await client.post(await buildPostInput(), ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "thread": {
      rejectExtraPositionals(pos, v.file ? 0 : 1, "threads thread");
      const threadFile = v.file ?? pos[0];
      if (!threadFile) throw new PubKitError("args.invalid", "thread requires --file <items.json>.");
      const items = await loadJsonFile(threadFile);
      if (!Array.isArray(items)) throw new PubKitError("args.invalid", "Thread file must be a JSON array.");
      const receipt = await client.thread(items as ThreadsPostInput[], {
        delayMs: intOpt(v["delay-ms"], "delay-ms"),
        signal: ctx.signal,
      });
      ctx.writeStdout(receipt);
      return exitCodeForThreadReceipt(receipt);
    }
    case "delete": {
      rejectExtraPositionals(pos, 1, "threads delete");
      if (!pos[0]) throw new PubKitError("args.invalid", "delete requires <media-id>.");
      const res = await client.delete(pos[0], ctx.signal);
      ctx.writeStdout(res);
      return res.deleted ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.RUNTIME_ERROR;
    }
    case "sync": {
      rejectExtraPositionals(pos, 0, "threads sync");
      const storage = parseStorage(v as Record<string, unknown>);
      const result = await client.sync(storage, {
        includeReplies: !v["no-replies"],
        since: v.since,
        until: v.until,
        fullSync: v["full-sync"],
        refreshExisting: v["refresh-existing"],
        downloadMedia: parseDownloadMediaFlag(v as Record<string, unknown>),
        hydrateMetrics: v["hydrate-metrics"],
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
      return result.failedIds.length > 0 ? CLI_EXIT_CODES.PARTIAL_FAILURE : CLI_EXIT_CODES.SUCCESS;
    }
    case "account-insights": {
      rejectExtraPositionals(pos, 0, "threads account-insights");
      ctx.writeStdout(await client.getAccountInsights({ since: v.since, until: v.until, signal: ctx.signal }));
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "search": {
      ctx.writeStdout(
        await client.search(pos.join(" "), {
          searchType,
          searchMode,
          mediaType,
          since: v.since,
          until: v.until,
          maxItems: intOpt(v["max-items"], "max-items", { min: 1 }),
          maxPages: intOpt(v["max-pages"], "max-pages", { min: 1 }),
          signal: ctx.signal,
        }),
      );
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "profile": {
      rejectExtraPositionals(pos, 1, "threads profile");
      if (!pos[0]) throw new PubKitError("args.invalid", "profile requires <username>.");
      ctx.writeStdout(await client.lookupProfile(pos[0], ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    }
    default:
      throw new PubKitError("args.invalid", `Unknown threads command "${command}". Run "pubkit threads --help".`);
  }
}
