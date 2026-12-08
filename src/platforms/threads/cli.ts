/**
 * Thin CLI adapter for `pubkit threads <command> [options]`.
 */

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  CLI_EXIT_CODES,
  PubKitError,
  SessionStore,
  loadThreadsCredentials,
  type StorageGrouping,
  type StorageLayout,
} from "../../core/index.ts";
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

async function readTextOption(textOpt?: string, textFileOpt?: string): Promise<string> {
  if (textOpt !== undefined && textFileOpt !== undefined) {
    throw new PubKitError("args.invalid", "Specify either --text or --text-file, not both.");
  }
  if (textOpt !== undefined) return textOpt;
  if (textFileOpt === "-") {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  if (textFileOpt) return readFile(textFileOpt, "utf8");
  return "";
}

function intOpt(val: string | undefined, name: string): number | undefined {
  if (val === undefined) return undefined;
  const n = Number(val);
  if (!Number.isInteger(n) || n < 0) {
    throw new PubKitError("args.invalid", `--${name} must be a non-negative integer (got "${val}").`);
  }
  return n;
}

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
  const sessionFile = typeof values["session-file"] === "string" ? values["session-file"] : undefined;
  const sessionStore = sessionFile
    ? new SessionStore({
        platform: "threads",
        sessionFile,
        onWarn: (w) => ctx.writeStderr(`Warning: ${w}`),
      })
    : undefined;
  const timeoutMs = intOpt(typeof values["timeout-ms"] === "string" ? values["timeout-ms"] : undefined, "timeout-ms");
  return new ThreadsClient({ credentials, sessionStore, timeoutMs, logger: ctx.logger });
}

function parseStorage(values: Record<string, unknown>): StorageLayout {
  const postsDir = typeof values["posts-dir"] === "string" ? values["posts-dir"] : "";
  if (!postsDir) throw new PubKitError("args.invalid", "--posts-dir is required.");
  const grouping = typeof values["grouping"] === "string" ? values["grouping"] : "ym";
  if (grouping !== "ym" && grouping !== "flat") {
    throw new PubKitError("args.invalid", `--grouping must be "ym" or "flat".`);
  }
  return {
    postsDir,
    metadataDir: typeof values["metadata-dir"] === "string" ? values["metadata-dir"] : undefined,
    stateFile: typeof values["state-file"] === "string" ? values["state-file"] : undefined,
    mediaDir: typeof values["media-dir"] === "string" ? values["media-dir"] : undefined,
    imagesDir: typeof values["images-dir"] === "string" ? values["images-dir"] : undefined,
    videosDir: typeof values["videos-dir"] === "string" ? values["videos-dir"] : undefined,
    attachmentsDir: typeof values["attachments-dir"] === "string" ? values["attachments-dir"] : undefined,
    grouping: grouping as StorageGrouping,
  };
}

export async function runThreadsCli(ctx: PlatformCliContext): Promise<number> {
  const [command, ...rest] = ctx.args;
  if (!command || command === "-h" || command === "--help") {
    ctx.writeStderr(THREADS_HELP.trimEnd());
    return CLI_EXIT_CODES.SUCCESS;
  }

  const parsed = parseArgs({
    args: rest,
    allowPositionals: true,
    strict: true,
    options: {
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
      "posts-dir": { type: "string" },
      "metadata-dir": { type: "string" },
      "state-file": { type: "string" },
      "media-dir": { type: "string" },
      "images-dir": { type: "string" },
      "videos-dir": { type: "string" },
      "attachments-dir": { type: "string" },
      grouping: { type: "string" },
      "full-sync": { type: "boolean" },
      "refresh-existing": { type: "boolean" },
      "download-media": { type: "boolean" },
      "hydrate-metrics": { type: "boolean" },
      "recent-days": { type: "string" },
    },
  });

  const v = parsed.values;
  const pos = parsed.positionals;

  const buildPostInput = async (): Promise<ThreadsPostInput> => ({
    text: await readTextOption(v.text, v["text-file"]),
    imageUrl: v["image-url"],
    videoUrl: v["video-url"],
    altText: v["alt-text"],
    linkAttachment: v["link-attachment"],
    topicTag: v["topic-tag"],
    replyToId: v["reply-to"],
    quotePostId: v["quote-post"],
    replyControl: v["reply-control"] as ThreadsReplyControl | undefined,
    isGhostPost: v["ghost-post"],
    isMadeWithAi: v["made-with-ai"],
    isSpoilerMedia: v["spoiler-media"],
  });

  if (command === "validate") {
    const res = validateThreadsPost(await buildPostInput());
    ctx.writeStdout(res);
    return res.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  const client = await buildClient(v, ctx);
  try {
    switch (command) {
      case "me":
        ctx.writeStdout(await client.getMe(ctx.signal));
        return CLI_EXIT_CODES.SUCCESS;
      case "quota":
        ctx.writeStdout(await client.getQuota(ctx.signal));
        return CLI_EXIT_CODES.SUCCESS;
      case "post": {
        const input = await buildPostInput();
        if (v["dry-run"]) {
          const check = client.validatePost(input);
          ctx.writeStdout({ dryRun: true, validation: check, input: { ...input, text: check.normalizedText } });
          return check.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
        }
        ctx.writeStdout(await client.post(input, ctx.signal));
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "thread": {
        const threadFile = v.file ?? pos[0];
        if (!threadFile) throw new PubKitError("args.invalid", "thread requires --file <items.json>.");
        const items = JSON.parse(await readFile(threadFile, "utf8")) as ThreadsPostInput[];
        if (!Array.isArray(items)) throw new PubKitError("args.invalid", "Thread file must be a JSON array.");
        if (v["dry-run"]) {
          const check = client.validateThread(items);
          ctx.writeStdout({ dryRun: true, ...check });
          return check.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
        }
        const receipt = await client.thread(items, {
          delayMs: intOpt(v["delay-ms"], "delay-ms"),
          signal: ctx.signal,
        });
        ctx.writeStdout(receipt);
        if (receipt.ok) return CLI_EXIT_CODES.SUCCESS;
        return receipt.partial ? CLI_EXIT_CODES.PARTIAL_FAILURE : CLI_EXIT_CODES.RUNTIME_ERROR;
      }
      case "repost": {
        if (!pos[0]) throw new PubKitError("args.invalid", "repost requires <media-id>.");
        ctx.writeStdout(await client.repost(pos[0], ctx.signal));
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "delete": {
        if (!pos[0]) throw new PubKitError("args.invalid", "delete requires <media-id>.");
        ctx.writeStdout(await client.delete(pos[0], ctx.signal));
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "activity": {
        ctx.writeStdout(
          await client.getActivity({
            includeReplies: !v["no-replies"],
            includeGhostPosts: v["include-ghost-posts"],
            since: v.since,
            until: v.until,
            maxItems: intOpt(v["max-items"], "max-items"),
            maxPages: intOpt(v["max-pages"], "max-pages"),
            signal: ctx.signal,
          }),
        );
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "sync": {
        const storage = parseStorage(v);
        ctx.writeStdout(
          await client.sync(storage, {
            includeReplies: !v["no-replies"],
            includeGhostPosts: v["include-ghost-posts"],
            since: v.since,
            until: v.until,
            fullSync: v["full-sync"],
            refreshExisting: v["refresh-existing"],
            downloadMedia: v["download-media"],
            hydrateMetrics: v["hydrate-metrics"],
            maxItems: intOpt(v["max-items"], "max-items"),
            maxPages: intOpt(v["max-pages"], "max-pages"),
            signal: ctx.signal,
          }),
        );
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "refresh-metrics": {
        const storage = parseStorage(v);
        ctx.writeStdout(
          await client.refreshMetrics(storage, {
            ids: pos.length > 0 ? pos : undefined,
            recentDays: intOpt(v["recent-days"], "recent-days"),
            signal: ctx.signal,
          }),
        );
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "account-insights": {
        ctx.writeStdout(await client.getAccountInsights({ since: v.since, until: v.until, signal: ctx.signal }));
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "search": {
        ctx.writeStdout(
          await client.search(pos.join(" "), {
            searchType: v["search-type"] as "TOP" | "RECENT" | undefined,
            searchMode: v["search-mode"] as "KEYWORD" | "TAG" | undefined,
            mediaType: v["media-type"] as "TEXT" | "IMAGE" | "VIDEO" | undefined,
            since: v.since,
            until: v.until,
            maxItems: intOpt(v["max-items"], "max-items"),
            maxPages: intOpt(v["max-pages"], "max-pages"),
            signal: ctx.signal,
          }),
        );
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "profile": {
        if (!pos[0]) throw new PubKitError("args.invalid", "profile requires <username>.");
        ctx.writeStdout(await client.lookupProfile(pos[0], ctx.signal));
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "replies": {
        if (!pos[0]) throw new PubKitError("args.invalid", "replies requires <media-id>.");
        ctx.writeStdout(
          await client.getReplies(pos[0], {
            maxItems: intOpt(v["max-items"], "max-items"),
            maxPages: intOpt(v["max-pages"], "max-pages"),
            signal: ctx.signal,
          }),
        );
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "conversation": {
        if (!pos[0]) throw new PubKitError("args.invalid", "conversation requires <media-id>.");
        ctx.writeStdout(
          await client.getConversation(pos[0], {
            maxItems: intOpt(v["max-items"], "max-items"),
            maxPages: intOpt(v["max-pages"], "max-pages"),
            signal: ctx.signal,
          }),
        );
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "hide-reply": {
        if (!pos[0]) throw new PubKitError("args.invalid", "hide-reply requires <reply-id>.");
        ctx.writeStdout(await client.hideReply(pos[0], !v.unhide, ctx.signal));
        return CLI_EXIT_CODES.SUCCESS;
      }
      default:
        throw new PubKitError("args.invalid", `Unknown threads command "${command}". Run "pubkit threads --help".`);
    }
  } finally {
    client.close();
  }
}
