/**
 * Thin CLI adapter for `pubkit bluesky <command> [options]`.
 */

import {
  CLI_EXIT_CODES,
  PubKitError,
  SessionStore,
  collectCredentialSecrets,
  loadBlueskyCredentials,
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
import { BlueskyClient } from "./client.ts";
import type { BlueskyImageInput, BlueskyPostInput } from "./types.ts";
import { validateBlueskyPost } from "./validate.ts";

const BSKY_HELP = `PubKit Bluesky / AT Protocol commands

Usage:
  pubkit bluesky <command> [options]

Commands:
  validate               Validate graphemes, UTF-8 bytes, facets, and embeds offline
  resolve <handle>       Resolve handle -> DID
  identity               Resolve account DID and custom #atproto_pds endpoint
  post                   Publish a single post (--dry-run validates without sending)
  thread                 Publish a pre-validated self-reply thread from JSON file
  delete <uri|rkey>      Delete a post by AT-URI or rkey
  get <at-uri...>        Fetch hydrated posts + engagement metrics (auto-batched in groups of 25)
  sync                   Idempotent Canonical JSON sync + lossless getBlob media archival
  refresh-metrics        Refresh engagement metrics in batches of 25 AT-URIs
  search <query>         Search Bluesky posts (author, lang, domain, tag, date, sort)
  feed <url|at-uri>      Fetch posts from a custom feed generator
  list-feed <at-uri>     Fetch posts from a Bluesky list

Common options:
  --credentials <path>   Path to pubkit/bluesky-credentials@1 JSON (or PUBKIT_BLUESKY_CREDENTIALS_FILE)
  --session-file <path>  Optional lock-protected JWT session cache (recommended!)

Run "pubkit bluesky <command> --help" for command-specific options.
`;

const BSKY_FLAG_HELP: Record<string, string> = {
  credentials: "--credentials <path>         Path to pubkit/bluesky-credentials@1 JSON (or PUBKIT_BLUESKY_CREDENTIALS_FILE)",
  "session-file": "--session-file <path>        Lock-protected JWT session cache file (0600)",
  text: "--text <string>              Post text content (<=300 graphemes)",
  "text-file": "--text-file <path|->         Read post text from UTF-8 file (or '-' for stdin)",
  lang: "--lang <bcp47>               Post language or search language filter (repeatable on post/validate)",
  tag: "--tag <name>                 Hashtag metadata or search tag filter (repeatable)",
  image: "--image <path>               Attach a local image file (repeatable, up to 4)",
  alt: "--alt <text>                 Alt text matching each --image flag in order (repeatable)",
  "raw-media": "--raw-media                  Upload local image/video bytes untouched (skip sanitization & resize)",
  file: "--file <items.json>          Path to JSON array of BlueskyPostInput items for thread",
  sort: "--sort <top|latest>          Search sort order",
  since: "--since <iso-utc>            Return posts at or after UTC ISO-8601 timestamp",
  until: "--until <iso-utc>            Return posts before UTC ISO-8601 timestamp",
  author: "--author <handle|did>        Restrict search results to a single author",
  domain: "--domain <hostname>          Restrict search results to posts linking to <hostname>",
};

const BSKY_COMMAND_HELP: Record<string, CommandHelpSpec> = {
  validate: { usage: "validate [options]", summary: "Validate graphemes, UTF-8 bytes, facets, and embeds offline" },
  resolve: { usage: "resolve <handle> [options]", summary: "Resolve a Bluesky handle to its DID" },
  identity: { usage: "identity [options]", summary: "Resolve account DID and custom #atproto_pds endpoint" },
  post: { usage: "post [options]", summary: "Publish a single post (--dry-run validates without sending)" },
  thread: { usage: "thread [--file <items.json> | <items.json>] [options]", summary: "Publish a pre-validated self-reply thread from JSON file" },
  delete: { usage: "delete <at-uri|rkey> [options]", summary: "Delete an app.bsky.feed.post record by AT-URI or rkey" },
  get: { usage: "get <at-uri...> [options]", summary: "Fetch hydrated posts and engagement metrics (auto-batched in groups of 25)" },
  sync: { usage: "sync <--dir <root> | --posts-dir <path>> [options]", summary: "Idempotent Canonical JSON sync + lossless getBlob media archival" },
  "refresh-metrics": { usage: "refresh-metrics <--dir <root> | --posts-dir <path>> [at-uri...] [options]", summary: "Refresh engagement metrics in batches of 25 AT-URIs" },
  search: { usage: "search <query> [options]", summary: "Search Bluesky posts with author, lang, domain, tag, and date filters" },
  feed: { usage: "feed <bsky-feed-url|at-uri> [options]", summary: "Fetch posts from a custom feed generator" },
  "list-feed": { usage: "list-feed <list-at-uri> [options]", summary: "Fetch posts from a Bluesky list" },
};

const COMMON_FLAGS = ["credentials", "session-file", "timeout-ms"];
const STORAGE_FLAGS = ["dir", "posts-dir", "metadata-dir", "state-file", "media-dir", "images-dir", "videos-dir", "grouping"];

const ALLOWED_FLAGS: Record<string, ReadonlySet<string>> = {
  validate: new Set(["text", "text-file", "lang", "tag", "image", "alt", "raw-media", "no-file-check"]),
  resolve: new Set(["timeout-ms"]),
  identity: new Set(COMMON_FLAGS),
  post: new Set([...COMMON_FLAGS, "text", "text-file", "lang", "tag", "image", "alt", "raw-media", "dry-run", "no-file-check"]),
  thread: new Set([...COMMON_FLAGS, "file", "delay-ms", "raw-media", "dry-run", "no-file-check"]),
  delete: new Set(COMMON_FLAGS),
  get: new Set(COMMON_FLAGS),
  sync: new Set([...COMMON_FLAGS, ...STORAGE_FLAGS, "full-sync", "refresh-existing", "download-media", "no-download-media", "hydrate-metrics", "max-items", "max-pages"]),
  "refresh-metrics": new Set([...COMMON_FLAGS, ...STORAGE_FLAGS, "recent-days"]),
  search: new Set([...COMMON_FLAGS, "sort", "since", "until", "author", "lang", "domain", "tag", "cursor", "max-items", "max-pages"]),
  feed: new Set([...COMMON_FLAGS, "cursor", "max-items", "max-pages"]),
  "list-feed": new Set([...COMMON_FLAGS, "cursor", "max-items", "max-pages"]),
};

async function buildClient(values: Record<string, unknown>, ctx: PlatformCliContext): Promise<BlueskyClient> {
  const credPath =
    (typeof values["credentials"] === "string" ? values["credentials"] : undefined) ??
    process.env["PUBKIT_BLUESKY_CREDENTIALS_FILE"];
  if (!credPath) {
    throw new PubKitError(
      "auth.missing",
      "Bluesky credentials file required: pass --credentials <path> or set PUBKIT_BLUESKY_CREDENTIALS_FILE.",
    );
  }
  const credentials = await loadBlueskyCredentials(credPath, (w) => ctx.writeStderr(`Warning: ${w}`));
  ctx.logger.addSecrets(collectCredentialSecrets(credentials));
  const sessionFile = typeof values["session-file"] === "string" ? values["session-file"] : undefined;
  const sessionStore = sessionFile
    ? new SessionStore({
        platform: "bluesky",
        sessionFile,
        onWarn: (w) => ctx.writeStderr(`Warning: ${w}`),
      })
    : undefined;
  const timeoutMs = intOpt(
    typeof values["timeout-ms"] === "string" ? values["timeout-ms"] : undefined,
    "timeout-ms",
    { min: 1 },
  );
  return new BlueskyClient({ credentials, sessionStore, timeoutMs, logger: ctx.logger });
}

function parseImages(images?: string[], alts?: string[]): BlueskyImageInput[] | undefined {
  if (alts && alts.length > (images?.length ?? 0)) {
    throw new PubKitError("args.invalid", `Received ${alts.length} --alt flag(s) for only ${images?.length ?? 0} --image flag(s).`);
  }
  if (!images || images.length === 0) return undefined;
  return images.map((p, idx) => ({ path: p, alt: alts?.[idx] ?? "" }));
}

export async function runBlueskyCli(ctx: PlatformCliContext): Promise<number> {
  const [command, ...rest] = ctx.args;
  if (!command || command === "-h" || command === "--help") {
    ctx.writeStderr(BSKY_HELP.trimEnd());
    return command ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  const allowed = Object.hasOwn(ALLOWED_FLAGS, command) ? ALLOWED_FLAGS[command] : undefined;
  if (!allowed) {
    throw new PubKitError("args.invalid", `Unknown bluesky command "${command}". Run "pubkit bluesky --help".`);
  }

  if (rest.includes("-h") || rest.includes("--help")) {
    ctx.writeStderr(formatCommandHelp("bluesky", command, BSKY_COMMAND_HELP[command]!, allowed, BSKY_FLAG_HELP));
    return CLI_EXIT_CODES.SUCCESS;
  }

  const parsed = parseCommandArgs(rest, {
    credentials: { type: "string" },
    "session-file": { type: "string" },
    "timeout-ms": { type: "string" },
    text: { type: "string" },
    "text-file": { type: "string" },
    lang: { type: "string", multiple: true },
    tag: { type: "string", multiple: true },
    image: { type: "string", multiple: true },
    alt: { type: "string", multiple: true },
    "raw-media": { type: "boolean" },
    "dry-run": { type: "boolean" },
    "no-file-check": { type: "boolean" },
    file: { type: "string" },
    "delay-ms": { type: "string" },
    cursor: { type: "string" },
    "max-items": { type: "string" },
    "max-pages": { type: "string" },
    sort: { type: "string" },
    since: { type: "string" },
    until: { type: "string" },
    author: { type: "string" },
    domain: { type: "string" },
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
  rejectUnsupportedFlags(v as Record<string, unknown>, allowed, `bluesky ${command}`);

  const sort = enumOpt(v.sort, "sort", ["top", "latest"] as const);

  if (command === "validate") {
    rejectExtraPositionals(pos, 0, "bluesky validate");
    const text = await readTextOption(v.text, v["text-file"], ctx.signal);
    const input: BlueskyPostInput = {
      text,
      langs: v.lang,
      tags: v.tag,
      images: parseImages(v.image, v.alt),
      ...(v["raw-media"] ? { rawMedia: true } : {}),
    };
    const res = validateBlueskyPost(input, { checkFiles: !v["no-file-check"] });
    ctx.writeStdout(res);
    return res.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  if (command === "post" && v["dry-run"]) {
    rejectExtraPositionals(pos, 0, "bluesky post");
    const text = await readTextOption(v.text, v["text-file"], ctx.signal);
    const input: BlueskyPostInput = {
      text,
      langs: v.lang,
      tags: v.tag,
      images: parseImages(v.image, v.alt),
      ...(v["raw-media"] ? { rawMedia: true } : {}),
    };
    const check = validateBlueskyPost(input, { checkFiles: !v["no-file-check"] });
    ctx.writeStdout({ dryRun: true, validation: check, input: { ...input, text: check.normalizedText } });
    return check.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  if (command === "thread" && v["dry-run"]) {
    rejectExtraPositionals(pos, v.file ? 0 : 1, "bluesky thread");
    const threadFile = v.file ?? pos[0];
    if (!threadFile) throw new PubKitError("args.invalid", "thread requires --file <items.json>.");
    const items = await loadJsonFile(threadFile);
    if (!Array.isArray(items) || items.length === 0) {
      throw new PubKitError("args.invalid", "Thread file must be a non-empty JSON array.");
    }
    const normalizedItems = (items as BlueskyPostInput[]).map((item) =>
      v["raw-media"] ? { ...item, rawMedia: true } : item,
    );
    const check = new BlueskyClient({
      credentials: { format: "pubkit/bluesky-credentials@1", account: { did: "did:plc:dryrun" } },
    }).validateThread(normalizedItems, { checkFiles: !v["no-file-check"] });
    ctx.writeStdout({ dryRun: true, ...check });
    return check.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
  }

  if (command === "resolve") {
    rejectExtraPositionals(pos, 1, "bluesky resolve");
    if (!pos[0]) throw new PubKitError("args.invalid", "resolve requires <handle>.");
    const publicClient = new BlueskyClient({
      credentials: { format: "pubkit/bluesky-credentials@1", account: { did: "did:plc:public" } },
      timeoutMs: intOpt(v["timeout-ms"], "timeout-ms", { min: 1 }),
      logger: ctx.logger,
    });
    ctx.writeStdout({ handle: pos[0], did: await publicClient.resolveHandle(pos[0], ctx.signal) });
    return CLI_EXIT_CODES.SUCCESS;
  }

  const client = await buildClient(v as Record<string, unknown>, ctx);
  switch (command) {
    case "identity":
      rejectExtraPositionals(pos, 0, "bluesky identity");
      ctx.writeStdout(await client.resolveIdentity(ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    case "post": {
      rejectExtraPositionals(pos, 0, "bluesky post");
      const text = await readTextOption(v.text, v["text-file"], ctx.signal);
      const input: BlueskyPostInput = {
        text,
        langs: v.lang,
        tags: v.tag,
        images: parseImages(v.image, v.alt),
        ...(v["raw-media"] ? { rawMedia: true } : {}),
      };
      ctx.writeStdout(await client.post(input, ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "thread": {
      rejectExtraPositionals(pos, v.file ? 0 : 1, "bluesky thread");
      const threadFile = v.file ?? pos[0];
      if (!threadFile) throw new PubKitError("args.invalid", "thread requires --file <items.json>.");
      const items = await loadJsonFile(threadFile);
      if (!Array.isArray(items)) throw new PubKitError("args.invalid", "Thread file must be a JSON array.");
      const normalizedItems = (items as BlueskyPostInput[]).map((item) =>
        v["raw-media"] ? { ...item, rawMedia: true } : item,
      );
      const receipt = await client.thread(normalizedItems, {
        delayMs: intOpt(v["delay-ms"], "delay-ms"),
        signal: ctx.signal,
      });
      ctx.writeStdout(receipt);
      return exitCodeForThreadReceipt(receipt);
    }
    case "delete": {
      rejectExtraPositionals(pos, 1, "bluesky delete");
      if (!pos[0]) throw new PubKitError("args.invalid", "delete requires <at-uri|rkey>.");
      ctx.writeStdout(await client.delete(pos[0], ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "get": {
      if (pos.length === 0) throw new PubKitError("args.invalid", "get requires at least one AT-URI.");
      ctx.writeStdout(await client.getPosts(pos, ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "sync": {
      rejectExtraPositionals(pos, 0, "bluesky sync");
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
      ctx.writeStdout(
        await client.refreshMetrics(storage, {
          uris: pos.length > 0 ? pos : undefined,
          recentDays: intOpt(v["recent-days"], "recent-days"),
          signal: ctx.signal,
        }),
      );
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "search": {
      ctx.writeStdout(
        await client.search(pos.join(" "), {
          sort,
          since: v.since,
          until: v.until,
          author: v.author,
          lang: v.lang?.[0],
          domain: v.domain,
          tags: v.tag,
          cursor: v.cursor,
          maxItems: intOpt(v["max-items"], "max-items", { min: 1 }),
          maxPages: intOpt(v["max-pages"], "max-pages", { min: 1 }),
          signal: ctx.signal,
        }),
      );
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "feed": {
      rejectExtraPositionals(pos, 1, "bluesky feed");
      if (!pos[0]) throw new PubKitError("args.invalid", "feed requires <bsky-feed-url|at-uri>.");
      ctx.writeStdout(
        await client.getFeed(pos[0], {
          cursor: v.cursor,
          maxItems: intOpt(v["max-items"], "max-items", { min: 1 }),
          maxPages: intOpt(v["max-pages"], "max-pages", { min: 1 }),
          signal: ctx.signal,
        }),
      );
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "list-feed": {
      rejectExtraPositionals(pos, 1, "bluesky list-feed");
      if (!pos[0]) throw new PubKitError("args.invalid", "list-feed requires <list-at-uri>.");
      ctx.writeStdout(
        await client.getListFeed(pos[0], {
          cursor: v.cursor,
          maxItems: intOpt(v["max-items"], "max-items", { min: 1 }),
          maxPages: intOpt(v["max-pages"], "max-pages", { min: 1 }),
          signal: ctx.signal,
        }),
      );
      return CLI_EXIT_CODES.SUCCESS;
    }
    default:
      throw new PubKitError("args.invalid", `Unknown bluesky command "${command}". Run "pubkit bluesky --help".`);
  }
}
