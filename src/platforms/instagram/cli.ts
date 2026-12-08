/**
 * Thin CLI adapter for `pubkit instagram <command> [options]`.
 */

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  CLI_EXIT_CODES,
  PubKitError,
  SessionStore,
  loadInstagramCredentials,
  type InstagramAuthMode,
  type StorageGrouping,
  type StorageLayout,
} from "../../core/index.ts";
import type { PlatformCliContext } from "../../cli.ts";
import { InstagramClient } from "./client.ts";
import type {
  InstagramHashtagPolicy,
  InstagramPostInput,
  InstagramPostKind,
  InstagramTrialGraduationStrategy,
} from "./types.ts";
import { validateInstagramPost } from "./validate.ts";

const IG_HELP = `PubKit Meta Instagram Graph API commands

Usage:
  pubkit instagram <command> [options]

Commands:
  validate                    Validate caption, hashtags, JPEG/aspect-ratio, video limits, and authMode offline
  quota                       Fetch 24h content_publishing_limit + app usage headers
  post                        Publish photo, carousel (--file), reel, trial-reel, or story (--dry-run supported)
  delete <media-id>           Delete an Instagram media post (facebook-login + instagram_manage_contents only)
  comment <media-id>          Post a comment on a media item (--text)
  comments <media-id>         List comments on a media item
  hide-comment <comment-id>   Hide or unhide a comment (--unhide to restore)
  delete-comment <comment-id> Delete a comment
  activity                    Fetch own media (+ optional --include-stories)
  sync                        Idempotent Canonical JSON sync + immediate expiring signed-URL media archival
  refresh-metrics             Refresh post-April 2025 unified views Insights schema
  account-insights            Fetch account-level Insights
  discover-profile <username> Lookup a public Business/Creator profile via business_discovery
  hashtag-search <tag>        Search top/recent hashtag media (facebook-login only; 30 unique/7d)

Common options:
  --credentials <path>        Path to pubkit/instagram-credentials@1 JSON (or PUBKIT_INSTAGRAM_CREDENTIALS_FILE)
  --session-file <path>       Optional lock-protected session cache for instagram-login token refresh
`;

async function readCaptionOption(textOpt?: string, textFileOpt?: string): Promise<string> {
  if (textOpt !== undefined && textFileOpt !== undefined) {
    throw new PubKitError("args.invalid", "Specify either --caption or --caption-file, not both.");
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

async function buildClient(values: Record<string, unknown>, ctx: PlatformCliContext): Promise<InstagramClient> {
  const credPath =
    (typeof values["credentials"] === "string" ? values["credentials"] : undefined) ??
    process.env["PUBKIT_INSTAGRAM_CREDENTIALS_FILE"];
  if (!credPath) {
    throw new PubKitError(
      "auth.missing",
      "Instagram credentials file required: pass --credentials <path> or set PUBKIT_INSTAGRAM_CREDENTIALS_FILE.",
    );
  }
  const credentials = await loadInstagramCredentials(credPath, (w) => ctx.writeStderr(`Warning: ${w}`));
  const sessionFile = typeof values["session-file"] === "string" ? values["session-file"] : undefined;
  const sessionStore = sessionFile
    ? new SessionStore({
        platform: "instagram",
        sessionFile,
        onWarn: (w) => ctx.writeStderr(`Warning: ${w}`),
      })
    : undefined;
  const timeoutMs = intOpt(typeof values["timeout-ms"] === "string" ? values["timeout-ms"] : undefined, "timeout-ms");
  const hashtagPolicy =
    typeof values["hashtag-policy"] === "string"
      ? (values["hashtag-policy"] as InstagramHashtagPolicy)
      : undefined;
  return new InstagramClient({ credentials, sessionStore, timeoutMs, hashtagPolicy, logger: ctx.logger });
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

export async function runInstagramCli(ctx: PlatformCliContext): Promise<number> {
  const [command, ...rest] = ctx.args;
  if (!command || command === "-h" || command === "--help") {
    ctx.writeStderr(IG_HELP.trimEnd());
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
      "auth-mode": { type: "string" },
      "hashtag-policy": { type: "string" },
      kind: { type: "string" },
      caption: { type: "string" },
      "caption-file": { type: "string" },
      text: { type: "string" },
      "image-url": { type: "string" },
      "video-url": { type: "string" },
      "video-path": { type: "string" },
      "cover-url": { type: "string" },
      "alt-text": { type: "string" },
      "trial-strategy": { type: "string" },
      "first-comment": { type: "string" },
      "first-comment-delay-ms": { type: "string" },
      "share-to-feed": { type: "boolean" },
      file: { type: "string" },
      "dry-run": { type: "boolean" },
      "no-file-check": { type: "boolean" },
      "include-stories": { type: "boolean" },
      "max-items": { type: "string" },
      "max-pages": { type: "string" },
      period: { type: "string" },
      since: { type: "string" },
      until: { type: "string" },
      mode: { type: "string" },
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

  const buildPostInput = async (): Promise<InstagramPostInput> => {
    if (v.file) {
      return JSON.parse(await readFile(v.file, "utf8")) as InstagramPostInput;
    }
    const kind = (v.kind ?? (v["video-url"] || v["video-path"] ? "reel" : "photo")) as InstagramPostKind;
    return {
      kind,
      caption: await readCaptionOption(v.caption, v["caption-file"]),
      imageUrl: v["image-url"],
      videoUrl: v["video-url"],
      videoPath: v["video-path"],
      coverUrl: v["cover-url"],
      altText: v["alt-text"],
      shareToFeed: v["share-to-feed"],
      trialGraduationStrategy: v["trial-strategy"] as InstagramTrialGraduationStrategy | undefined,
      firstComment: v["first-comment"],
      firstCommentDelayMs: intOpt(v["first-comment-delay-ms"], "first-comment-delay-ms"),
    };
  };

  if (command === "validate") {
    const input = await buildPostInput();
    const res = validateInstagramPost(input, {
      authMode: v["auth-mode"] as InstagramAuthMode | undefined,
      hashtagPolicy: v["hashtag-policy"] as InstagramHashtagPolicy | undefined,
      checkFiles: !v["no-file-check"],
    });
    ctx.writeStdout(res);
    return res.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  const client = await buildClient(v, ctx);
  try {
    switch (command) {
      case "quota":
        ctx.writeStdout(await client.getQuota(ctx.signal));
        return CLI_EXIT_CODES.SUCCESS;
      case "post": {
        const input = await buildPostInput();
        if (v["dry-run"]) {
          const check = client.validatePost(input, { checkFiles: !v["no-file-check"] });
          ctx.writeStdout({ dryRun: true, validation: check, input: { ...input, caption: check.normalizedText } });
          return check.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
        }
        ctx.writeStdout(await client.post(input, ctx.signal));
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "delete": {
        if (!pos[0]) throw new PubKitError("args.invalid", "delete requires <media-id>.");
        ctx.writeStdout(await client.delete(pos[0], ctx.signal));
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "comment": {
        if (!pos[0]) throw new PubKitError("args.invalid", "comment requires <media-id>.");
        const msg = v.text ?? v.caption ?? "";
        ctx.writeStdout(await client.comment(pos[0], msg, ctx.signal));
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "comments": {
        if (!pos[0]) throw new PubKitError("args.invalid", "comments requires <media-id>.");
        ctx.writeStdout(
          await client.getComments(pos[0], { limit: intOpt(v["max-items"], "max-items"), signal: ctx.signal }),
        );
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "hide-comment": {
        if (!pos[0]) throw new PubKitError("args.invalid", "hide-comment requires <comment-id>.");
        ctx.writeStdout(await client.hideComment(pos[0], !v.unhide, ctx.signal));
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "delete-comment": {
        if (!pos[0]) throw new PubKitError("args.invalid", "delete-comment requires <comment-id>.");
        ctx.writeStdout(await client.deleteComment(pos[0], ctx.signal));
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "activity": {
        ctx.writeStdout(
          await client.getActivity({
            includeStories: v["include-stories"],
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
            includeStories: v["include-stories"],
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
        ctx.writeStdout(
          await client.getAccountInsights({
            period: v.period as "day" | "week" | "days_28" | undefined,
            since: v.since,
            until: v.until,
            signal: ctx.signal,
          }),
        );
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "discover-profile": {
        if (!pos[0]) throw new PubKitError("args.invalid", "discover-profile requires <username>.");
        ctx.writeStdout(await client.discoverProfile(pos[0], ctx.signal));
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "hashtag-search": {
        if (!pos[0]) throw new PubKitError("args.invalid", "hashtag-search requires <tag>.");
        const mode = v.mode === "recent" ? "recent" : "top";
        ctx.writeStdout(await client.hashtagSearch(pos[0], mode, ctx.signal));
        return CLI_EXIT_CODES.SUCCESS;
      }
      default:
        throw new PubKitError("args.invalid", `Unknown instagram command "${command}". Run "pubkit instagram --help".`);
    }
  } finally {
    client.close();
  }
}
