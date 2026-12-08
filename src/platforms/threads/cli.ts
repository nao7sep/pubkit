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
  intOpt,
  loadJsonFile,
  parseCommandArgs,
  parseStorage,
  readTextOption,
  rejectExtraPositionals,
  rejectUnsupportedFlags,
} from "../../cli-shared.ts";
import type { PlatformCliContext } from "../../cli.ts";
import { ThreadsClient } from "./client.ts";
import type { ThreadsPostInput, ThreadsReplyControl } from "./types.ts";
import { validateThreadsPost } from "./validate.ts";

const THREADS_HELP = `PubKit Meta Threads API commands

Usage:
  pubkit threads <command> [options]

Commands:
  validate               Validate length (emoji UTF-8 bytes), links (<=5), tags, and attachments offline
  me                     Fetch authenticated Threads profile
  quota                  Fetch 24h publishing, reply, and delete quotas
  post                   Publish a post (--dry-run validates without sending)
  thread                 Publish a pre-validated reply chain from JSON file
  repost <id>            Repost an existing Threads post
  delete <id>            Delete a Threads post (100/24h quota)
  activity               Fetch disjoint own threads + replies (+ optional --include-ghost-posts)
  sync                   Idempotent Canonical JSON sync + immediate expiring signed-URL media archival
  refresh-metrics        Refresh post insights (saves is always null/unsupported)
  account-insights       Fetch account-level insights
  search <query>         Keyword/tag search (2,200/24h quota)
  profile <username>     Lookup public profile (>=100 followers)
  replies <id>           Fetch direct replies to a post
  conversation <id>      Fetch full flattened conversation
  hide-reply <id>        Hide or unhide a reply (--unhide to restore)

Common options:
  --credentials <path>   Path to pubkit/threads-credentials@1 JSON (or PUBKIT_THREADS_CREDENTIALS_FILE)
  --session-file <path>  Optional lock-protected session cache for proactive >=24h/<60d token refresh
`;

const COMMON_FLAGS = ["credentials", "session-file", "timeout-ms"];
const STORAGE_FLAGS = ["posts-dir", "metadata-dir", "state-file", "media-dir", "images-dir", "videos-dir", "grouping"];
const POST_FLAGS = ["text", "text-file", "image-url", "video-url", "alt-text", "link-attachment", "topic-tag", "reply-to", "quote-post", "reply-control", "ghost-post", "made-with-ai", "spoiler-media"];

const ALLOWED_FLAGS: Record<string, ReadonlySet<string>> = {
  validate: new Set(POST_FLAGS),
  me: new Set(COMMON_FLAGS),
  quota: new Set(COMMON_FLAGS),
  post: new Set([...COMMON_FLAGS, ...POST_FLAGS, "dry-run"]),
  thread: new Set([...COMMON_FLAGS, "file", "delay-ms", "dry-run"]),
  repost: new Set(COMMON_FLAGS),
  delete: new Set(COMMON_FLAGS),
  activity: new Set([...COMMON_FLAGS, "include-ghost-posts", "no-replies", "since", "until", "max-items", "max-pages"]),
  sync: new Set([...COMMON_FLAGS, ...STORAGE_FLAGS, "include-ghost-posts", "no-replies", "since", "until", "full-sync", "refresh-existing", "download-media", "hydrate-metrics", "max-items", "max-pages"]),
  "refresh-metrics": new Set([...COMMON_FLAGS, ...STORAGE_FLAGS, "recent-days"]),
  "account-insights": new Set([...COMMON_FLAGS, "since", "until"]),
  search: new Set([...COMMON_FLAGS, "search-type", "search-mode", "media-type", "since", "until", "max-items", "max-pages"]),
  profile: new Set(COMMON_FLAGS),
  replies: new Set([...COMMON_FLAGS, "max-items", "max-pages"]),
  conversation: new Set([...COMMON_FLAGS, "max-items", "max-pages"]),
  "hide-reply": new Set([...COMMON_FLAGS, "unhide"]),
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

  const allowed = ALLOWED_FLAGS[command];
  if (!allowed) {
    throw new PubKitError("args.invalid", `Unknown threads command "${command}". Run "pubkit threads --help".`);
  }

  if (rest.includes("-h") || rest.includes("--help")) {
    ctx.writeStderr(THREADS_HELP.trimEnd());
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
    "ghost-post": { type: "boolean" },
    "made-with-ai": { type: "boolean" },
    "spoiler-media": { type: "boolean" },
    "dry-run": { type: "boolean" },
    file: { type: "string" },
    "delay-ms": { type: "string" },
    "include-ghost-posts": { type: "boolean" },
    "no-replies": { type: "boolean" },
    since: { type: "string" },
    until: { type: "string" },
    "max-items": { type: "string" },
    "max-pages": { type: "string" },
    "search-type": { type: "string" },
    "search-mode": { type: "string" },
    "media-type": { type: "string" },
    unhide: { type: "boolean" },
    ...SHARED_STORAGE_OPTIONS,
    "full-sync": { type: "boolean" },
    "refresh-existing": { type: "boolean" },
    "download-media": { type: "boolean" },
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
    isGhostPost: v["ghost-post"],
    isMadeWithAi: v["made-with-ai"],
    isSpoilerMedia: v["spoiler-media"],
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
    case "quota":
      rejectExtraPositionals(pos, 0, "threads quota");
      ctx.writeStdout(await client.getQuota(ctx.signal));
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
    case "repost": {
      rejectExtraPositionals(pos, 1, "threads repost");
      if (!pos[0]) throw new PubKitError("args.invalid", "repost requires <media-id>.");
      ctx.writeStdout(await client.repost(pos[0], ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "delete": {
      rejectExtraPositionals(pos, 1, "threads delete");
      if (!pos[0]) throw new PubKitError("args.invalid", "delete requires <media-id>.");
      const res = await client.delete(pos[0], ctx.signal);
      ctx.writeStdout(res);
      return res.deleted ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.RUNTIME_ERROR;
    }
    case "activity": {
      rejectExtraPositionals(pos, 0, "threads activity");
      ctx.writeStdout(
        await client.getActivity({
          includeReplies: !v["no-replies"],
          includeGhostPosts: v["include-ghost-posts"],
          since: v.since,
          until: v.until,
          maxItems: intOpt(v["max-items"], "max-items", { min: 1 }),
          maxPages: intOpt(v["max-pages"], "max-pages", { min: 1 }),
          signal: ctx.signal,
        }),
      );
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "sync": {
      rejectExtraPositionals(pos, 0, "threads sync");
      const storage = parseStorage(v as Record<string, unknown>);
      const result = await client.sync(storage, {
        includeReplies: !v["no-replies"],
        includeGhostPosts: v["include-ghost-posts"],
        since: v.since,
        until: v.until,
        fullSync: v["full-sync"],
        refreshExisting: v["refresh-existing"],
        downloadMedia: v["download-media"],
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
    case "replies": {
      rejectExtraPositionals(pos, 1, "threads replies");
      if (!pos[0]) throw new PubKitError("args.invalid", "replies requires <media-id>.");
      ctx.writeStdout(
        await client.getReplies(pos[0], {
          maxItems: intOpt(v["max-items"], "max-items", { min: 1 }),
          maxPages: intOpt(v["max-pages"], "max-pages", { min: 1 }),
          signal: ctx.signal,
        }),
      );
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "conversation": {
      rejectExtraPositionals(pos, 1, "threads conversation");
      if (!pos[0]) throw new PubKitError("args.invalid", "conversation requires <media-id>.");
      ctx.writeStdout(
        await client.getConversation(pos[0], {
          maxItems: intOpt(v["max-items"], "max-items", { min: 1 }),
          maxPages: intOpt(v["max-pages"], "max-pages", { min: 1 }),
          signal: ctx.signal,
        }),
      );
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "hide-reply": {
      rejectExtraPositionals(pos, 1, "threads hide-reply");
      if (!pos[0]) throw new PubKitError("args.invalid", "hide-reply requires <reply-id>.");
      ctx.writeStdout(await client.hideReply(pos[0], !v.unhide, ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    }
    default:
      throw new PubKitError("args.invalid", `Unknown threads command "${command}". Run "pubkit threads --help".`);
  }
}
