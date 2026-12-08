/**
 * Thin CLI adapter for `pubkit x <command> [options]`.
 */

import {
  CLI_EXIT_CODES,
  PubKitError,
  SessionStore,
  collectCredentialSecrets,
  loadXCredentials,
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
import { XClient } from "./client.ts";
import type { XMediaInput, XPostInput, XReplySettings } from "./types.ts";
import { validateXPost } from "./validate.ts";

const X_HELP = `PubKit X API v2 commands

Usage:
  pubkit x <command> [options]

Commands:
  validate            Validate text/media offline and estimate PPU cost
  me                  Fetch authenticated user profile
  post                Publish a single post (--dry-run validates without sending)
  thread              Publish a pre-validated self-reply thread from JSON file
  delete <id>         Delete a post by ID
  get <id...>         Fetch 1–100 posts by ID
  activity            Fetch own timeline without exclude (delta cursor + budget caps)
  metrics <id...>     Fetch public/private metrics for 1–100 post IDs
  sync                Idempotent Canonical JSON local sync with StorageLayout
  refresh-metrics     Refresh volatile metrics on locally synced posts
  search <query>      Search recent (7d) or --archive posts
  list-tweets <id>    Fetch posts from an X List
  bookmarks           Fetch authenticated user bookmarks (OAuth 2.0 PKCE only)
  resolve-user <u...> Resolve 1–100 usernames to IDs

Common options:
  --credentials <path>   Path to pubkit/x-credentials@1 JSON (or PUBKIT_X_CREDENTIALS_FILE)
  --session-file <path>  Lock-protected OAuth 2.0 session file (required for OAuth 2.0 refresh)
  --timeout-ms <ms>      Per-request timeout in milliseconds
`;

const COMMON_FLAGS = ["credentials", "session-file", "timeout-ms"];
const STORAGE_FLAGS = ["posts-dir", "metadata-dir", "state-file", "media-dir", "images-dir", "videos-dir", "grouping"];

const ALLOWED_FLAGS: Record<string, ReadonlySet<string>> = {
  validate: new Set(["text", "text-file", "image", "alt", "reply-to", "quote", "reply-settings", "long-form", "no-file-check"]),
  me: new Set(COMMON_FLAGS),
  post: new Set([...COMMON_FLAGS, "text", "text-file", "image", "alt", "reply-to", "quote", "reply-settings", "long-form", "dry-run", "no-file-check"]),
  thread: new Set([...COMMON_FLAGS, "file", "delay-ms", "dry-run", "no-file-check"]),
  delete: new Set(COMMON_FLAGS),
  get: new Set([...COMMON_FLAGS, "include-media", "include-private-metrics"]),
  metrics: new Set([...COMMON_FLAGS, "include-private-metrics"]),
  activity: new Set([...COMMON_FLAGS, "user-id", "since-id", "since-time", "until-time", "cursor", "max-items", "max-pages", "include-media", "include-private-metrics"]),
  sync: new Set([...COMMON_FLAGS, ...STORAGE_FLAGS, "user-id", "since-id", "since-time", "until-time", "cursor", "full-sync", "refresh-existing", "download-media", "include-private-metrics", "max-items", "max-pages"]),
  "refresh-metrics": new Set([...COMMON_FLAGS, ...STORAGE_FLAGS, "recent-days", "include-private-metrics"]),
  search: new Set([...COMMON_FLAGS, "archive", "sort-order", "since-id", "since-time", "until-time", "cursor", "max-items", "max-pages", "include-media"]),
  "list-tweets": new Set([...COMMON_FLAGS, "cursor", "max-items", "max-pages", "include-media"]),
  bookmarks: new Set([...COMMON_FLAGS, "user-id", "cursor", "max-items", "max-pages"]),
  "resolve-user": new Set(COMMON_FLAGS),
};

async function buildClient(values: Record<string, unknown>, ctx: PlatformCliContext): Promise<XClient> {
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
  ctx.logger.addSecrets(collectCredentialSecrets(credentials));
  const sessionFile = typeof values["session-file"] === "string" ? values["session-file"] : undefined;
  const sessionStore = sessionFile
    ? new SessionStore({
        platform: "x",
        sessionFile,
        onWarn: (w) => ctx.writeStderr(`Warning: ${w}`),
      })
    : undefined;
  const timeoutMs = intOpt(
    typeof values["timeout-ms"] === "string" ? values["timeout-ms"] : undefined,
    "timeout-ms",
    { min: 1 },
  );
  return new XClient({ credentials, sessionStore, timeoutMs, logger: ctx.logger });
}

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
  const [command, ...rest] = ctx.args;
  if (!command || command === "-h" || command === "--help") {
    ctx.writeStderr(X_HELP.trimEnd());
    return command ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  const allowed = ALLOWED_FLAGS[command];
  if (!allowed) {
    throw new PubKitError("args.invalid", `Unknown x command "${command}". Run "pubkit x --help".`);
  }

  if (rest.includes("-h") || rest.includes("--help")) {
    ctx.writeStderr(X_HELP.trimEnd());
    return CLI_EXIT_CODES.SUCCESS;
  }

  const parsed = parseCommandArgs(rest, {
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
    "no-include-private-metrics": { type: "boolean" },
    archive: { type: "boolean" },
    "sort-order": { type: "string" },
    ...SHARED_STORAGE_OPTIONS,
    "full-sync": { type: "boolean" },
    "refresh-existing": { type: "boolean" },
    "download-media": { type: "boolean" },
    "recent-days": { type: "string" },
  });

  const v = parsed.values;
  const pos = parsed.positionals;
  const effectiveAllowed = new Set([...allowed, ...(allowed.has("include-private-metrics") ? ["no-include-private-metrics"] : [])]);
  rejectUnsupportedFlags(v as Record<string, unknown>, effectiveAllowed, `x ${command}`);

  const replySettings = enumOpt(v["reply-settings"], "reply-settings", [
    "following",
    "mentionedUsers",
    "verified",
    "subscribers",
  ] as const) as XReplySettings | undefined;
  const sortOrder = enumOpt(v["sort-order"], "sort-order", ["recency", "relevancy"] as const);
  const includePrivateMetrics =
    v["no-include-private-metrics"] ? false : v["include-private-metrics"];

  if (command === "validate") {
    rejectExtraPositionals(pos, 0, "x validate");
    const text = await readTextOption(v.text, v["text-file"], ctx.signal);
    const input: XPostInput = {
      text,
      media: parseMediaFlags(v.image, v.alt),
      replyToId: v["reply-to"],
      quoteTweetId: v.quote,
      replySettings,
      longForm: v["long-form"],
    };
    const result = validateXPost(input, { checkFiles: !v["no-file-check"] });
    ctx.writeStdout(result);
    return result.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  if (command === "post" && v["dry-run"]) {
    rejectExtraPositionals(pos, 0, "x post");
    const text = await readTextOption(v.text, v["text-file"], ctx.signal);
    const input: XPostInput = {
      text,
      media: parseMediaFlags(v.image, v.alt),
      replyToId: v["reply-to"],
      quoteTweetId: v.quote,
      replySettings,
      longForm: v["long-form"],
    };
    const check = validateXPost(input, { checkFiles: !v["no-file-check"] });
    ctx.writeStdout({ dryRun: true, validation: check, input: { ...input, text: check.normalizedText } });
    return check.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  if (command === "thread" && v["dry-run"]) {
    rejectExtraPositionals(pos, v.file ? 0 : 1, "x thread");
    const threadFile = v.file ?? pos[0];
    if (!threadFile) throw new PubKitError("args.invalid", "thread requires --file <items.json>.");
    const items = await loadJsonFile(threadFile);
    if (!Array.isArray(items) || items.length === 0) {
      throw new PubKitError("args.invalid", "Thread file must contain a non-empty JSON array of post objects.");
    }
    const results = (items as XPostInput[]).map((item) => validateXPost(item, { checkFiles: !v["no-file-check"] }));
    const valid = results.every((r) => r.valid);
    ctx.writeStdout({ dryRun: true, valid, results });
    return valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  const client = await buildClient(v as Record<string, unknown>, ctx);
  switch (command) {
    case "me":
      rejectExtraPositionals(pos, 0, "x me");
      ctx.writeStdout(await client.getMe(ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    case "post": {
      rejectExtraPositionals(pos, 0, "x post");
      const text = await readTextOption(v.text, v["text-file"], ctx.signal);
      const input: XPostInput = {
        text,
        media: parseMediaFlags(v.image, v.alt),
        replyToId: v["reply-to"],
        quoteTweetId: v.quote,
        replySettings,
        longForm: v["long-form"],
      };
      ctx.writeStdout(await client.post(input, ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "thread": {
      rejectExtraPositionals(pos, v.file ? 0 : 1, "x thread");
      const threadFile = v.file ?? pos[0];
      if (!threadFile) throw new PubKitError("args.invalid", "thread requires --file <items.json>.");
      const items = await loadJsonFile(threadFile);
      if (!Array.isArray(items)) {
        throw new PubKitError("args.invalid", "Thread file must contain a JSON array of post objects.");
      }
      const receipt = await client.thread(items as XPostInput[], {
        delayMs: intOpt(v["delay-ms"], "delay-ms"),
        signal: ctx.signal,
      });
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
      ctx.writeStdout(
        await client.getTweets(pos, {
          includeMedia: v["include-media"],
          includePrivateMetrics,
          signal: ctx.signal,
        }),
      );
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "metrics": {
      if (pos.length === 0) throw new PubKitError("args.invalid", "metrics requires at least one <tweet-id>.");
      ctx.writeStdout(
        await client.getTweets(pos, {
          includePrivateMetrics: includePrivateMetrics ?? true,
          signal: ctx.signal,
        }),
      );
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "activity": {
      rejectExtraPositionals(pos, 0, "x activity");
      ctx.writeStdout(
        await client.getActivity({
          userId: v["user-id"],
          sinceId: v["since-id"],
          sinceTime: v["since-time"],
          untilTime: v["until-time"],
          cursor: v.cursor,
          maxItems: intOpt(v["max-items"], "max-items", { min: 1 }),
          maxPages: intOpt(v["max-pages"], "max-pages", { min: 1 }),
          includeMedia: v["include-media"],
          includePrivateMetrics,
          signal: ctx.signal,
        }),
      );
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
        downloadMedia: v["download-media"],
        includePrivateMetrics,
        maxItems: intOpt(v["max-items"], "max-items", { min: 1 }),
        maxPages: intOpt(v["max-pages"], "max-pages", { min: 1 }),
        signal: ctx.signal,
      });
      ctx.writeStdout(result);
      return result.itemErrors.length > 0 ? CLI_EXIT_CODES.PARTIAL_FAILURE : CLI_EXIT_CODES.SUCCESS;
    }
    case "refresh-metrics": {
      const storage = parseStorage(v as Record<string, unknown>);
      ctx.writeStdout(
        await client.refreshMetrics(storage, {
          ids: pos.length > 0 ? pos : undefined,
          recentDays: intOpt(v["recent-days"], "recent-days"),
          includePrivateMetrics,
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
    case "bookmarks": {
      rejectExtraPositionals(pos, 0, "x bookmarks");
      ctx.writeStdout(
        await client.getBookmarks({
          userId: v["user-id"],
          cursor: v.cursor,
          maxItems: intOpt(v["max-items"], "max-items", { min: 1 }),
          maxPages: intOpt(v["max-pages"], "max-pages", { min: 1 }),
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
}
