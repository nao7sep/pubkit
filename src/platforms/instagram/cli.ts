/**
 * Thin CLI adapter for `pubkit instagram <command> [options]`.
 */

import {
  CLI_EXIT_CODES,
  PubKitError,
  collectCredentialSecrets,
  loadInstagramCredentials,
} from "../../core/index.ts";
import {
  SHARED_STORAGE_OPTIONS,
  enumOpt,
  intOpt,
  loadJsonFile,
  parseCommandArgs,
  parseDownloadMediaFlag,
  parseStorage,
  readTextOption,
  rejectExtraPositionals,
  rejectUnsupportedFlags,
} from "../../cli-shared.ts";
import type { PlatformCliContext } from "../../cli.ts";
import { InstagramClient } from "./client.ts";
import type {
  InstagramHashtagPolicy,
  InstagramPostInput,
  InstagramPostKind,
  InstagramTrialGraduationStrategy,
} from "./types.ts";
import { validateInstagramPost } from "./validate.ts";

const IG_HELP = `PubKit Meta Instagram Graph API commands (Facebook Login)

Usage:
  pubkit instagram <command> [options]

Commands:
  validate                    Validate caption, hashtags, JPEG/aspect-ratio, and video limits offline
  post                        Publish photo, carousel (--file), reel, or trial-reel (--dry-run supported)
  delete <media-id>           Delete an Instagram media post
  sync                        Idempotent Canonical JSON sync + expiring signed-URL media archival
  refresh-metrics             Refresh post-April 2025 unified views Insights schema
  account-insights            Fetch account-level Insights (daily)
  discover-profile <username> Lookup a public Business/Creator profile via business_discovery
  hashtag-search <tag>        Search top/recent hashtag media (30 unique/7d)

Common options:
  --credentials <path>        Path to pubkit/instagram-credentials@1 JSON (or PUBKIT_INSTAGRAM_CREDENTIALS_FILE)
  --timeout-ms <ms>           Per-request timeout in milliseconds
`;

const COMMON_FLAGS = ["credentials", "timeout-ms"];
const STORAGE_FLAGS = ["dir", "posts-dir", "metadata-dir", "state-file", "media-dir", "images-dir", "videos-dir", "grouping"];
const POST_FLAGS = [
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
  "first-comment-delay-ms",
  "share-to-feed",
  "no-share-to-feed",
  "file",
  "hashtag-policy",
  "no-file-check",
];

const ALLOWED_FLAGS: Record<string, ReadonlySet<string>> = {
  validate: new Set(POST_FLAGS),
  post: new Set([...COMMON_FLAGS, ...POST_FLAGS, "dry-run"]),
  delete: new Set(COMMON_FLAGS),
  sync: new Set([...COMMON_FLAGS, ...STORAGE_FLAGS, "full-sync", "refresh-existing", "download-media", "no-download-media", "hydrate-metrics", "max-items", "max-pages"]),
  "refresh-metrics": new Set([...COMMON_FLAGS, ...STORAGE_FLAGS, "recent-days"]),
  "account-insights": new Set([...COMMON_FLAGS, "since", "until"]),
  "discover-profile": new Set(COMMON_FLAGS),
  "hashtag-search": new Set([...COMMON_FLAGS, "mode"]),
};

async function buildClient(
  values: Record<string, unknown>,
  hashtagPolicy: InstagramHashtagPolicy | undefined,
  ctx: PlatformCliContext,
): Promise<InstagramClient> {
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
  ctx.logger.addSecrets(collectCredentialSecrets(credentials));
  const timeoutMs = intOpt(
    typeof values["timeout-ms"] === "string" ? values["timeout-ms"] : undefined,
    "timeout-ms",
    { min: 1 },
  );
  return new InstagramClient({ credentials, timeoutMs, hashtagPolicy, logger: ctx.logger });
}

export async function runInstagramCli(ctx: PlatformCliContext): Promise<number> {
  const [command, ...rest] = ctx.args;
  if (!command || command === "-h" || command === "--help") {
    ctx.writeStderr(IG_HELP.trimEnd());
    return command ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  const allowed = ALLOWED_FLAGS[command];
  if (!allowed) {
    throw new PubKitError("args.invalid", `Unknown instagram command "${command}". Run "pubkit instagram --help".`);
  }

  if (rest.includes("-h") || rest.includes("--help")) {
    ctx.writeStderr(IG_HELP.trimEnd());
    return CLI_EXIT_CODES.SUCCESS;
  }

  const parsed = parseCommandArgs(rest, {
    credentials: { type: "string" },
    "timeout-ms": { type: "string" },
    "hashtag-policy": { type: "string" },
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
    "first-comment-delay-ms": { type: "string" },
    "share-to-feed": { type: "boolean" },
    "no-share-to-feed": { type: "boolean" },
    file: { type: "string" },
    "dry-run": { type: "boolean" },
    "no-file-check": { type: "boolean" },
    "max-items": { type: "string" },
    "max-pages": { type: "string" },
    since: { type: "string" },
    until: { type: "string" },
    mode: { type: "string" },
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
  rejectUnsupportedFlags(v as Record<string, unknown>, allowed, `instagram ${command}`);

  const hashtagPolicy = enumOpt(v["hashtag-policy"], "hashtag-policy", [
    "warn-5",
    "strict-5",
    "legacy-30",
  ] as const) as InstagramHashtagPolicy | undefined;
  const explicitKind = enumOpt(v.kind, "kind", ["photo", "carousel", "reel", "trial-reel"] as const) as
    | InstagramPostKind
    | undefined;
  const trialStrategy = enumOpt(v["trial-strategy"], "trial-strategy", ["MANUAL", "SS_PERFORMANCE"] as const) as
    | InstagramTrialGraduationStrategy
    | undefined;
  const hashtagMode = enumOpt(v.mode, "mode", ["top", "recent"] as const);
  const shareToFeed = v["no-share-to-feed"] ? false : v["share-to-feed"];

  const buildPostInput = async (): Promise<InstagramPostInput> => {
    if (v.file) {
      const conflicting = [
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
      ].filter((k) => (v as Record<string, unknown>)[k] !== undefined);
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
      return loaded as InstagramPostInput;
    }

    const inferredKind: InstagramPostKind =
      explicitKind ?? (trialStrategy ? "trial-reel" : v["video-url"] || v["video-path"] ? "reel" : "photo");

    return {
      kind: inferredKind,
      caption: await readTextOption(v.caption, v["caption-file"], ctx.signal, {
        textFlag: "--caption",
        fileFlag: "--caption-file",
      }),
      imageUrl: v["image-url"],
      videoUrl: v["video-url"],
      videoPath: v["video-path"],
      coverUrl: v["cover-url"],
      altText: v["alt-text"],
      shareToFeed,
      trialGraduationStrategy: trialStrategy,
      firstComment: v["first-comment"],
      firstCommentDelayMs: intOpt(v["first-comment-delay-ms"], "first-comment-delay-ms"),
    };
  };

  if (command === "validate") {
    rejectExtraPositionals(pos, 0, "instagram validate");
    const input = await buildPostInput();
    const res = validateInstagramPost(input, {
      hashtagPolicy,
      checkFiles: !v["no-file-check"],
    });
    ctx.writeStdout(res);
    return res.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  if (command === "post" && v["dry-run"]) {
    rejectExtraPositionals(pos, 0, "instagram post");
    const input = await buildPostInput();
    const check = validateInstagramPost(input, {
      hashtagPolicy,
      checkFiles: !v["no-file-check"],
    });
    ctx.writeStdout({ dryRun: true, validation: check, input: { ...input, caption: check.normalizedText } });
    return check.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  const client = await buildClient(v as Record<string, unknown>, hashtagPolicy, ctx);
  switch (command) {
    case "post": {
      rejectExtraPositionals(pos, 0, "instagram post");
      const created = await client.post(await buildPostInput(), ctx.signal);
      ctx.writeStdout(created);
      return created.firstCommentError ? CLI_EXIT_CODES.PARTIAL_FAILURE : CLI_EXIT_CODES.SUCCESS;
    }
    case "delete": {
      rejectExtraPositionals(pos, 1, "instagram delete");
      if (!pos[0]) throw new PubKitError("args.invalid", "delete requires <media-id>.");
      const res = await client.delete(pos[0], ctx.signal);
      ctx.writeStdout(res);
      return res.deleted ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.RUNTIME_ERROR;
    }
    case "sync": {
      rejectExtraPositionals(pos, 0, "instagram sync");
      const storage = parseStorage(v as Record<string, unknown>);
      const result = await client.sync(storage, {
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
      rejectExtraPositionals(pos, 0, "instagram account-insights");
      ctx.writeStdout(await client.getAccountInsights({ since: v.since, until: v.until, signal: ctx.signal }));
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "discover-profile": {
      rejectExtraPositionals(pos, 1, "instagram discover-profile");
      if (!pos[0]) throw new PubKitError("args.invalid", "discover-profile requires <username>.");
      ctx.writeStdout(await client.discoverProfile(pos[0], ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "hashtag-search": {
      rejectExtraPositionals(pos, 1, "instagram hashtag-search");
      if (!pos[0]) throw new PubKitError("args.invalid", "hashtag-search requires <tag>.");
      ctx.writeStdout(await client.hashtagSearch(pos[0], hashtagMode ?? "top", ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    }
    default:
      throw new PubKitError("args.invalid", `Unknown instagram command "${command}". Run "pubkit instagram --help".`);
  }
}
