/**
 * Thin CLI adapter for `pubkit instagram <command> [options]`.
 */

import {
  COMMON_CLI_OPTIONS,
  DRY_RUN_CLI_OPTIONS,
  STORAGE_FLAG_NAMES,
  SYNC_CLI_OPTIONS,
  SYNC_FLAG_NAMES,
  enumOpt,
  intOpt,
  loadJsonFile,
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
  type CommandSpec,
} from "../../cli-shared.ts";
import type { PlatformCliContext } from "../../cli.ts";
import { loadInstagramCredentials } from "../../core/credentials.ts";
import { CLI_EXIT_CODES, PubKitError } from "../../core/errors.ts";
import { InstagramClient } from "./client.ts";
import type {
  InstagramPostInput,
  InstagramPostKind,
  InstagramTrialGraduationStrategy,
} from "./types.ts";
import { validateInstagramPost } from "./validate.ts";

const IG_HELP = `PubKit Meta Instagram Graph API commands (Facebook Login)

Usage:
  pubkit instagram <command> [options]

Commands:
  post                        Publish photo, carousel (--file), reel, or trial-reel (--dry-run validates without sending)
  delete <media-id>           Delete an Instagram media post
  sync                        Idempotent Canonical JSON sync + expiring signed-URL media archival
  refresh-metrics             Refresh post-April 2025 unified views Insights schema
  account-insights            Fetch account-level Insights (daily)
  discover-profile <username> Lookup a public Business/Creator profile via business_discovery
  hashtag-search <tag>        Search top/recent hashtag media (30 unique/7d)

Common options:
  --credentials <path>        Path to pubkit/instagram-credentials@1 JSON (or PUBKIT_INSTAGRAM_CREDENTIALS_FILE)
  --timeout-ms <ms>           Per-request timeout in milliseconds

Run "pubkit instagram <command> --help" for command-specific options.
`;

const IG_FLAG_HELP: Record<string, string> = {
  credentials: "--credentials <path>         Path to pubkit/instagram-credentials@1 JSON (or PUBKIT_INSTAGRAM_CREDENTIALS_FILE)",
  kind: "--kind <kind>                photo | carousel | reel | trial-reel",
  caption: "--caption <string>           Post caption text (<=2200 chars)",
  "caption-file": "--caption-file <path|->      Read caption text from UTF-8 file (or '-' for stdin)",
  "image-url": "--image-url <https-url>      Public HTTPS JPEG image URL",
  "video-url": "--video-url <https-url>      Public HTTPS video URL for reel/trial-reel",
  "video-path": "--video-path <path>          Local MP4/MOV file streamed via rupload.facebook.com",
  "cover-url": "--cover-url <https-url>      Public HTTPS cover image URL for reel",
  "alt-text": "--alt-text <text>            Alt text for photo post",
  "trial-strategy": "--trial-strategy <mode>      MANUAL | SS_PERFORMANCE (for trial-reel)",
  "first-comment": "--first-comment <text>       Optional first comment posted after publish",
  "share-to-feed": "--share-to-feed              Show reel on main profile grid",
  "no-share-to-feed": "--no-share-to-feed           Keep reel off main profile grid",
  file: "--file <post.json>           Path to JSON InstagramPostInput object (required for carousel)",
  "raw-media": "--raw-media                  Upload local video bytes untouched (skip metadata stripping)",
  since: "--since <iso-utc|unix>       Start timestamp for account-insights",
  until: "--until <iso-utc|unix>       End timestamp for account-insights",
  mode: "--mode <top|recent>          Hashtag media ranking mode (default: top)",
};

const COMMON = ["credentials", "timeout-ms"];
const INLINE_POST_FLAGS = [
  "kind",
  "caption",
  "caption-file",
  "image-url",
  "video-url",
  "video-path",
  "cover-url",
  "alt-text",
  "trial-strategy",
  "first-comment",
  "share-to-feed",
  "no-share-to-feed",
];
const IG_COMMANDS: Record<string, CommandSpec> = {
  post: {
    usage: "post [options]",
    summary: "Publish photo, carousel (--file), reel, or trial-reel (--dry-run validates without sending)",
    flags: [...COMMON, ...INLINE_POST_FLAGS, "file", "raw-media", "no-file-check", "dry-run"],
  },
  delete: { usage: "delete <media-id> [options]", summary: "Delete an Instagram media post", flags: COMMON },
  sync: {
    usage: "sync <--dir <root> | --posts-dir <path>> [options]",
    summary: "Idempotent Canonical JSON sync + expiring signed-URL media archival",
    flags: [...COMMON, ...SYNC_FLAG_NAMES, "hydrate-metrics"],
  },
  "refresh-metrics": {
    usage: "refresh-metrics <--dir <root> | --posts-dir <path>> [media-id...] [options]",
    summary: "Refresh post-April 2025 unified views Insights schema",
    flags: [...COMMON, ...STORAGE_FLAG_NAMES, "recent-days"],
  },
  "account-insights": { usage: "account-insights [options]", summary: "Fetch daily account-level Instagram Insights", flags: [...COMMON, "since", "until"] },
  "discover-profile": { usage: "discover-profile <username> [options]", summary: "Lookup a public Business/Creator profile via business_discovery", flags: COMMON },
  "hashtag-search": { usage: "hashtag-search <tag> [options]", summary: "Search top/recent hashtag media (30 unique hashtags per 7 days)", flags: [...COMMON, "mode"] },
};

export async function runInstagramCli(ctx: PlatformCliContext): Promise<number> {
  const resolved = resolvePlatformCommandHelp("instagram", ctx, IG_HELP, IG_COMMANDS, IG_FLAG_HELP);
  if ("exitCode" in resolved) return resolved.exitCode;
  const { command, rest, allowed } = resolved;

  const { values: v, positionals: pos } = parseCommandArgs(rest, {
    ...COMMON_CLI_OPTIONS,
    ...DRY_RUN_CLI_OPTIONS,
    ...SYNC_CLI_OPTIONS,
    kind: { type: "string" },
    caption: { type: "string" },
    "caption-file": { type: "string" },
    "image-url": { type: "string" },
    "video-url": { type: "string" },
    "video-path": { type: "string" },
    "cover-url": { type: "string" },
    "alt-text": { type: "string" },
    "trial-strategy": { type: "string" },
    "first-comment": { type: "string" },
    "share-to-feed": { type: "boolean" },
    "no-share-to-feed": { type: "boolean" },
    file: { type: "string" },
    "raw-media": { type: "boolean" },
    since: { type: "string" },
    until: { type: "string" },
    mode: { type: "string" },
  });
  rejectUnsupportedFlags(v as Record<string, unknown>, allowed, `instagram ${command}`);

  if (v["share-to-feed"] && v["no-share-to-feed"]) {
    throw new PubKitError("args.invalid", "Specify either --share-to-feed or --no-share-to-feed, not both.");
  }

  const explicitKind = enumOpt(v.kind, "kind", ["photo", "carousel", "reel", "trial-reel"] as const) as InstagramPostKind | undefined;
  const trialStrategy = enumOpt(v["trial-strategy"], "trial-strategy", ["MANUAL", "SS_PERFORMANCE"] as const) as InstagramTrialGraduationStrategy | undefined;
  const hashtagMode = enumOpt(v.mode, "mode", ["top", "recent"] as const);
  const shareToFeed = v["no-share-to-feed"] ? false : v["share-to-feed"];

  const buildPostInput = async (): Promise<InstagramPostInput> => {
    if (v.file) {
      const conflicting = INLINE_POST_FLAGS.filter((k) => (v as Record<string, unknown>)[k] !== undefined);
      if (conflicting.length > 0) {
        throw new PubKitError(
          "args.invalid",
          `Cannot combine --file with inline post flag(s): ${conflicting.map((k) => `--${k}`).join(", ")}`,
        );
      }
      const loaded = await loadJsonFile(v.file);
      if (!loaded || typeof loaded !== "object" || Array.isArray(loaded)) {
        throw new PubKitError("args.invalid", "Instagram --file must contain a JSON object.");
      }
      const loadedObj = loaded as InstagramPostInput;
      return v["raw-media"] ? { ...loadedObj, rawMedia: true } : loadedObj;
    }

    return {
      kind: explicitKind ?? (trialStrategy ? "trial-reel" : v["video-url"] || v["video-path"] ? "reel" : "photo"),
      caption: await readTextOption(v.caption, v["caption-file"], ctx.signal, { textFlag: "--caption", fileFlag: "--caption-file" }),
      imageUrl: v["image-url"],
      videoUrl: v["video-url"],
      videoPath: v["video-path"],
      coverUrl: v["cover-url"],
      altText: v["alt-text"],
      shareToFeed,
      trialGraduationStrategy: trialStrategy,
      firstComment: v["first-comment"],
      ...(v["raw-media"] ? { rawMedia: true } : {}),
    };
  };

  if (command === "post" && v["dry-run"]) {
    rejectExtraPositionals(pos, 0, "instagram post");
    const input = await buildPostInput();
    return runPostDryRun(input as unknown as Record<string, unknown>, validateInstagramPost(input, { checkFiles: !v["no-file-check"] }), ctx, "caption");
  }

  const { credentials, timeoutMs } = await resolvePlatformClientConfig({
    platform: "instagram",
    label: "Instagram",
    envVar: "PUBKIT_INSTAGRAM_CREDENTIALS_FILE",
    loadCredentials: loadInstagramCredentials,
    values: v as Record<string, unknown>,
    ctx,
  });
  const client = new InstagramClient({ credentials, timeoutMs, logger: ctx.logger });

  switch (command) {
    case "post": {
      rejectExtraPositionals(pos, 0, "instagram post");
      const created = await client.post(await buildPostInput(), ctx.signal);
      ctx.writeStdout(created);
      return created.firstCommentError ? CLI_EXIT_CODES.PARTIAL_FAILURE : CLI_EXIT_CODES.SUCCESS;
    }
    case "delete": {
      const res = await client.delete(requirePositional(pos, "instagram delete", "<media-id>"), ctx.signal);
      ctx.writeStdout(res);
      return res.deleted ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.RUNTIME_ERROR;
    }
    case "sync": {
      rejectExtraPositionals(pos, 0, "instagram sync");
      const result = await client.sync(parseStorage(v as Record<string, unknown>), {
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
      rejectExtraPositionals(pos, 0, "instagram account-insights");
      ctx.writeStdout(await client.getAccountInsights({ since: v.since, until: v.until, signal: ctx.signal }));
      return CLI_EXIT_CODES.SUCCESS;
    case "discover-profile":
      ctx.writeStdout(await client.discoverProfile(requirePositional(pos, "instagram discover-profile", "<username>"), ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    default:
      ctx.writeStdout(await client.hashtagSearch(requirePositional(pos, "instagram hashtag-search", "<tag>"), hashtagMode ?? "top", ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
  }
}
