/**
 * Thin CLI adapter for `pubkit x <command> [options]`.
 */

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  CLI_EXIT_CODES,
  PubKitError,
  SessionStore,
  loadXCredentials,
  type StorageGrouping,
  type StorageLayout,
} from "../../core/index.ts";
import type { PlatformCliContext } from "../../cli.ts";
import { XClient } from "./client.ts";
import type { XMediaInput, XPostInput, XReplySettings } from "./types.ts";
import { validateXPost } from "./validate.ts";

const X_HELP = `PubKit X API v2 commands

Usage:
  pubkit x <command> [options]

Commands:
  validate         Validate text/media offline and estimate PPU cost
  me               Fetch authenticated user profile
  post             Publish a single post (--dry-run validates without sending)
  thread           Publish a pre-validated self-reply thread from JSON file
  delete <id>      Delete a post by ID
  get <id...>      Fetch 1–100 posts by ID
  activity         Fetch own timeline without exclude (delta cursor + budget caps)
  metrics <id...>  Fetch public/private metrics for 1–100 post IDs
  sync             Idempotent Canonical JSON local sync with StorageLayout
  refresh-metrics  Refresh volatile metrics on locally synced posts
  search <query>   Search recent (7d) or --archive posts
  list-tweets <id> Fetch posts from an X List
  bookmarks        Fetch authenticated user bookmarks (OAuth 2.0 PKCE only)
  resolve-user <u...> Resolve 1–100 usernames to IDs

Common options:
  --credentials <path>   Path to pubkit/x-credentials@1 JSON (or PUBKIT_X_CREDENTIALS_FILE)
  --session-file <path>  Optional lock-protected OAuth 2.0 session file
  --timeout-ms <ms>      Per-request timeout in milliseconds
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
  if (textFileOpt) {
    return readFile(textFileOpt, "utf8");
  }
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

async function buildClient(
  values: Record<string, unknown>,
  ctx: PlatformCliContext,
): Promise<XClient> {
  const credPath =
    (typeof values["credentials"] === "string" ? values["credentials"] : undefined) ??
    process.env["PUBKIT_X_CREDENTIALS_FILE"];
  if (!credPath) {
    throw new PubKitError(
      "auth.missing",
      "X credentials file required: pass --credentials <path> or set PUBKIT_X_CREDENTIALS_FILE.",
    );
  }
  const credentials = await loadXCredentials(credPath, (w) => ctx.writeStderr(`Warning: ${w}`));
  const sessionFile = typeof values["session-file"] === "string" ? values["session-file"] : undefined;
  const sessionStore = sessionFile
    ? new SessionStore({
        platform: "x",
        sessionFile,
        onWarn: (w) => ctx.writeStderr(`Warning: ${w}`),
      })
    : undefined;
  const timeoutMs = intOpt(typeof values["timeout-ms"] === "string" ? values["timeout-ms"] : undefined, "timeout-ms");
  return new XClient({
    credentials,
    sessionStore,
    timeoutMs,
    logger: ctx.logger,
  });
}

function parseMediaFlags(images: string[] | undefined, alts: string[] | undefined): XMediaInput[] | undefined {
  if (!images || images.length === 0) return undefined;
  return images.map((p, idx) => ({
    path: p,
    ...(alts?.[idx] ? { altText: alts[idx] } : {}),
  }));
}

function parseStorageFlags(values: Record<string, unknown>): StorageLayout {
  const postsDir = typeof values["posts-dir"] === "string" ? values["posts-dir"] : "";
  if (!postsDir) {
    throw new PubKitError("args.invalid", "--posts-dir is required for sync / refresh-metrics.");
  }
  const groupingRaw = typeof values["grouping"] === "string" ? values["grouping"] : "ym";
  if (groupingRaw !== "ym" && groupingRaw !== "flat") {
    throw new PubKitError("args.invalid", `--grouping must be "ym" or "flat" (got "${groupingRaw}").`);
  }
  return {
    postsDir,
    metadataDir: typeof values["metadata-dir"] === "string" ? values["metadata-dir"] : undefined,
    stateFile: typeof values["state-file"] === "string" ? values["state-file"] : undefined,
    mediaDir: typeof values["media-dir"] === "string" ? values["media-dir"] : undefined,
    imagesDir: typeof values["images-dir"] === "string" ? values["images-dir"] : undefined,
    videosDir: typeof values["videos-dir"] === "string" ? values["videos-dir"] : undefined,
    attachmentsDir: typeof values["attachments-dir"] === "string" ? values["attachments-dir"] : undefined,
    grouping: groupingRaw as StorageGrouping,
  };
}

export async function runXCli(ctx: PlatformCliContext): Promise<number> {
  const [command, ...rest] = ctx.args;
  if (!command || command === "-h" || command === "--help") {
    ctx.writeStderr(X_HELP.trimEnd());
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
      image: { type: "string", multiple: true },
      alt: { type: "string", multiple: true },
      "reply-to": { type: "string" },
      quote: { type: "string" },
      "reply-settings": { type: "string" },
      "long-form": { type: "boolean" },
      "dry-run": { type: "boolean" },
      "no-file-check": { type: "boolean" },
      file: { type: "string" },
      "delay-ms": { type: "string" },
      "user-id": { type: "string" },
      "since-id": { type: "string" },
      "since-time": { type: "string" },
      "until-time": { type: "string" },
      cursor: { type: "string" },
      "max-items": { type: "string" },
      "max-pages": { type: "string" },
      "include-media": { type: "boolean" },
      "include-private-metrics": { type: "boolean" },
      archive: { type: "boolean" },
      "sort-order": { type: "string" },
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
      "recent-days": { type: "string" },
    },
  });

  const v = parsed.values;
  const pos = parsed.positionals;

  if (command === "validate") {
    const text = await readTextOption(v.text, v["text-file"]);
    const input: XPostInput = {
      text,
      media: parseMediaFlags(v.image, v.alt),
      replyToId: v["reply-to"],
      quoteTweetId: v.quote,
      replySettings: v["reply-settings"] as XReplySettings | undefined,
      longForm: v["long-form"],
    };
    const result = validateXPost(input, { checkFiles: !v["no-file-check"] });
    ctx.writeStdout(result);
    return result.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  const client = await buildClient(v, ctx);
  try {
    switch (command) {
      case "me": {
        ctx.writeStdout(await client.getMe(ctx.signal));
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "post": {
        const text = await readTextOption(v.text, v["text-file"]);
        const input: XPostInput = {
          text,
          media: parseMediaFlags(v.image, v.alt),
          replyToId: v["reply-to"],
          quoteTweetId: v.quote,
          replySettings: v["reply-settings"] as XReplySettings | undefined,
          longForm: v["long-form"],
        };
        if (v["dry-run"]) {
          const check = client.validatePost(input, { checkFiles: !v["no-file-check"] });
          ctx.writeStdout({ dryRun: true, validation: check, input: { ...input, text: check.normalizedText } });
          return check.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
        }
        const created = await client.post(input, ctx.signal);
        ctx.writeStdout(created);
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "thread": {
        const threadFile = v.file ?? pos[0];
        if (!threadFile) {
          throw new PubKitError("args.invalid", "thread requires --file <items.json> containing an array of XPostInput.");
        }
        const items = JSON.parse(await readFile(threadFile, "utf8")) as XPostInput[];
        if (!Array.isArray(items)) {
          throw new PubKitError("args.invalid", "Thread file must contain a JSON array of post objects.");
        }
        if (v["dry-run"]) {
          const check = client.validateThread(items, { checkFiles: !v["no-file-check"] });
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
      case "delete": {
        if (!pos[0]) throw new PubKitError("args.invalid", "delete requires <tweet-id>.");
        ctx.writeStdout(await client.delete(pos[0], ctx.signal));
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "get": {
        if (pos.length === 0) throw new PubKitError("args.invalid", "get requires at least one <tweet-id>.");
        ctx.writeStdout(
          await client.getTweets(pos, {
            includeMedia: v["include-media"],
            includePrivateMetrics: v["include-private-metrics"],
            signal: ctx.signal,
          }),
        );
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "metrics": {
        if (pos.length === 0) throw new PubKitError("args.invalid", "metrics requires at least one <tweet-id>.");
        ctx.writeStdout(
          await client.getTweets(pos, {
            includePrivateMetrics: v["include-private-metrics"] ?? true,
            signal: ctx.signal,
          }),
        );
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "activity": {
        ctx.writeStdout(
          await client.getActivity({
            userId: v["user-id"],
            sinceId: v["since-id"],
            sinceTime: v["since-time"],
            untilTime: v["until-time"],
            cursor: v.cursor,
            maxItems: intOpt(v["max-items"], "max-items"),
            maxPages: intOpt(v["max-pages"], "max-pages"),
            includeMedia: v["include-media"],
            includePrivateMetrics: v["include-private-metrics"],
            signal: ctx.signal,
          }),
        );
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "sync": {
        const storage = parseStorageFlags(v);
        ctx.writeStdout(
          await client.sync(storage, {
            userId: v["user-id"],
            fullSync: v["full-sync"],
            refreshExisting: v["refresh-existing"],
            downloadMedia: v["download-media"],
            includePrivateMetrics: v["include-private-metrics"],
            maxItems: intOpt(v["max-items"], "max-items"),
            maxPages: intOpt(v["max-pages"], "max-pages"),
            signal: ctx.signal,
          }),
        );
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "refresh-metrics": {
        const storage = parseStorageFlags(v);
        ctx.writeStdout(
          await client.refreshMetrics(storage, {
            ids: pos.length > 0 ? pos : undefined,
            recentDays: intOpt(v["recent-days"], "recent-days"),
            includePrivateMetrics: v["include-private-metrics"],
            signal: ctx.signal,
          }),
        );
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "search": {
        const query = pos.join(" ").trim();
        ctx.writeStdout(
          await client.search(query, {
            archive: v.archive,
            sortOrder: v["sort-order"] as "recency" | "relevancy" | undefined,
            sinceId: v["since-id"],
            sinceTime: v["since-time"],
            untilTime: v["until-time"],
            cursor: v.cursor,
            maxItems: intOpt(v["max-items"], "max-items"),
            maxPages: intOpt(v["max-pages"], "max-pages"),
            includeMedia: v["include-media"],
            signal: ctx.signal,
          }),
        );
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "list-tweets": {
        if (!pos[0]) throw new PubKitError("args.invalid", "list-tweets requires <list-id>.");
        ctx.writeStdout(
          await client.getListTweets(pos[0], {
            cursor: v.cursor,
            maxItems: intOpt(v["max-items"], "max-items"),
            maxPages: intOpt(v["max-pages"], "max-pages"),
            signal: ctx.signal,
          }),
        );
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "bookmarks": {
        ctx.writeStdout(
          await client.getBookmarks({
            userId: v["user-id"],
            cursor: v.cursor,
            maxItems: intOpt(v["max-items"], "max-items"),
            maxPages: intOpt(v["max-pages"], "max-pages"),
            signal: ctx.signal,
          }),
        );
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "resolve-user": {
        if (pos.length === 0) throw new PubKitError("args.invalid", "resolve-user requires at least one username.");
        ctx.writeStdout(await client.resolveUsers(pos, ctx.signal));
        return CLI_EXIT_CODES.SUCCESS;
      }
      default:
        throw new PubKitError("args.invalid", `Unknown x command "${command}". Run "pubkit x --help".`);
    }
  } finally {
    client.close();
  }
}
