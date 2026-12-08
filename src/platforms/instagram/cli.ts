/**
 * Thin CLI adapter for `pubkit instagram <command> [options]`.
 */

import {
  CLI_EXIT_CODES,
  PubKitError,
  SessionStore,
  collectCredentialSecrets,
  loadInstagramCredentials,
  type InstagramAuthMode,
} from "../../core/index.ts";
import {
  SHARED_STORAGE_OPTIONS,
  enumOpt,
  intOpt,
  loadJsonFile,
  parseCommandArgs,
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
  account-insights            Fetch account-level Insights (daily)
  discover-profile <username> Lookup a public Business/Creator profile via business_discovery (facebook-login only)
  hashtag-search <tag>        Search top/recent hashtag media (facebook-login only; 30 unique/7d)

Common options:
  --credentials <path>        Path to pubkit/instagram-credentials@1 JSON (or PUBKIT_INSTAGRAM_CREDENTIALS_FILE)
  --session-file <path>       Optional lock-protected session cache for instagram-login token refresh
`;

const COMMON_FLAGS = ["credentials", "session-file", "timeout-ms"];
const STORAGE_FLAGS = ["posts-dir", "metadata-dir", "state-file", "media-dir", "images-dir", "videos-dir", "grouping"];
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
  validate: new Set([...POST_FLAGS, "auth-mode"]),
  quota: new Set(COMMON_FLAGS),
  post: new Set([...COMMON_FLAGS, ...POST_FLAGS, "dry-run"]),
  delete: new Set(COMMON_FLAGS),
  comment: new Set([...COMMON_FLAGS, "text"]),
  comments: new Set([...COMMON_FLAGS, "max-items"]),
  "hide-comment": new Set([...COMMON_FLAGS, "unhide"]),
  "delete-comment": new Set(COMMON_FLAGS),
  activity: new Set([...COMMON_FLAGS, "include-stories", "max-items", "max-pages"]),
  sync: new Set([...COMMON_FLAGS, ...STORAGE_FLAGS, "include-stories", "full-sync", "refresh-existing", "download-media", "hydrate-metrics", "max-items", "max-pages"]),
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
  const sessionFile = typeof values["session-file"] === "string" ? values["session-file"] : undefined;
  const sessionStore = sessionFile
    ? new SessionStore({
        platform: "instagram",
        sessionFile,
        onWarn: (w) => ctx.writeStderr(`Warning: ${w}`),
      })
    : undefined;
  const timeoutMs = intOpt(
    typeof values["timeout-ms"] === "string" ? values["timeout-ms"] : undefined,
    "timeout-ms",
    { min: 1 },
  );
  return new InstagramClient({ credentials, sessionStore, timeoutMs, hashtagPolicy, logger: ctx.logger });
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
    "no-share-to-feed": { type: "boolean" },
    file: { type: "string" },
    "dry-run": { type: "boolean" },
    "no-file-check": { type: "boolean" },
    "include-stories": { type: "boolean" },
    "max-items": { type: "string" },
    "max-pages": { type: "string" },
    since: { type: "string" },
    until: { type: "string" },
    mode: { type: "string" },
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
  rejectUnsupportedFlags(v as Record<string, unknown>, allowed, `instagram ${command}`);

  const authMode = enumOpt(v["auth-mode"], "auth-mode", ["instagram-login", "facebook-login"] as const) as
    | InstagramAuthMode
    | undefined;
  const hashtagPolicy = enumOpt(v["hashtag-policy"], "hashtag-policy", [
    "warn-5",
    "strict-5",
    "legacy-30",
  ] as const) as InstagramHashtagPolicy | undefined;
  const explicitKind = enumOpt(v.kind, "kind", ["photo", "carousel", "reel", "trial-reel", "story"] as const) as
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

    // If --trial-strategy is provided without --kind, infer "trial-reel" so it never accidentally publishes a public Reel (S12).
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
      authMode,
      hashtagPolicy,
      checkFiles: !v["no-file-check"],
    });
    ctx.writeStdout(res);
    return res.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  if (command === "post" && v["dry-run"]) {
    rejectExtraPositionals(pos, 0, "instagram post");
    const input = await buildPostInput();
    // Load authMode from credentials if available, otherwise validate offline directly.
    let resolvedAuthMode = authMode;
    const credPath = v.credentials ?? process.env["PUBKIT_INSTAGRAM_CREDENTIALS_FILE"];
    if (!resolvedAuthMode && credPath) {
      const creds = await loadInstagramCredentials(credPath, (w) => ctx.writeStderr(`Warning: ${w}`));
      resolvedAuthMode = creds.authMode;
    }
    const check = validateInstagramPost(input, {
      authMode: resolvedAuthMode,
      hashtagPolicy,
      checkFiles: !v["no-file-check"],
    });
    ctx.writeStdout({ dryRun: true, validation: check, input: { ...input, caption: check.normalizedText } });
    return check.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  const client = await buildClient(v as Record<string, unknown>, hashtagPolicy, ctx);
  switch (command) {
    case "quota":
      rejectExtraPositionals(pos, 0, "instagram quota");
      ctx.writeStdout(await client.getQuota(ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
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
    case "comment": {
      rejectExtraPositionals(pos, 1, "instagram comment");
      if (!pos[0]) throw new PubKitError("args.invalid", "comment requires <media-id>.");
      if (!v.text) throw new PubKitError("args.invalid", "comment requires --text <message>.");
      ctx.writeStdout(await client.comment(pos[0], v.text, ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "comments": {
      rejectExtraPositionals(pos, 1, "instagram comments");
      if (!pos[0]) throw new PubKitError("args.invalid", "comments requires <media-id>.");
      ctx.writeStdout(
        await client.getComments(pos[0], { limit: intOpt(v["max-items"], "max-items", { min: 1 }), signal: ctx.signal }),
      );
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "hide-comment": {
      rejectExtraPositionals(pos, 1, "instagram hide-comment");
      if (!pos[0]) throw new PubKitError("args.invalid", "hide-comment requires <comment-id>.");
      ctx.writeStdout(await client.hideComment(pos[0], !v.unhide, ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "delete-comment": {
      rejectExtraPositionals(pos, 1, "instagram delete-comment");
      if (!pos[0]) throw new PubKitError("args.invalid", "delete-comment requires <comment-id>.");
      const res = await client.deleteComment(pos[0], ctx.signal);
      ctx.writeStdout(res);
      return res.deleted ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.RUNTIME_ERROR;
    }
    case "activity": {
      rejectExtraPositionals(pos, 0, "instagram activity");
      ctx.writeStdout(
        await client.getActivity({
          includeStories: v["include-stories"],
          maxItems: intOpt(v["max-items"], "max-items", { min: 1 }),
          maxPages: intOpt(v["max-pages"], "max-pages", { min: 1 }),
          signal: ctx.signal,
        }),
      );
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "sync": {
      rejectExtraPositionals(pos, 0, "instagram sync");
      const storage = parseStorage(v as Record<string, unknown>);
      const result = await client.sync(storage, {
        includeStories: v["include-stories"],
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
