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
  intOpt,
  loadJsonFile,
  parseCommandArgs,
  parseStorage,
  readTextOption,
  rejectExtraPositionals,
  rejectUnsupportedFlags,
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
  repost <at-uri> <cid>  Repost an existing post by AT-URI and CID
  delete <uri|rkey>      Delete a record by AT-URI or rkey
  get <at-uri...>        Fetch 1–25 hydrated posts + engagement metrics
  activity               List authoritative raw repo records via listRecords
  sync                   Idempotent Canonical JSON sync + lossless getBlob media archival
  refresh-metrics        Refresh engagement metrics in batches of 25 AT-URIs
  search <query>         Search Bluesky posts
  feed <url|at-uri>      Fetch posts from a custom feed generator
  list-feed <at-uri>     Fetch posts from a Bluesky list

Common options:
  --credentials <path>   Path to pubkit/bluesky-credentials@1 JSON (or PUBKIT_BLUESKY_CREDENTIALS_FILE)
  --session-file <path>  Optional lock-protected JWT session cache (recommended!)
`;

const COMMON_FLAGS = ["credentials", "session-file", "timeout-ms"];
const STORAGE_FLAGS = ["posts-dir", "metadata-dir", "state-file", "media-dir", "images-dir", "videos-dir", "grouping"];

const ALLOWED_FLAGS: Record<string, ReadonlySet<string>> = {
  validate: new Set(["text", "text-file", "lang", "tag", "image", "alt", "no-file-check"]),
  resolve: new Set(COMMON_FLAGS),
  identity: new Set(COMMON_FLAGS),
  post: new Set([...COMMON_FLAGS, "text", "text-file", "lang", "tag", "image", "alt", "dry-run", "no-file-check"]),
  thread: new Set([...COMMON_FLAGS, "file", "delay-ms", "dry-run", "no-file-check"]),
  repost: new Set(COMMON_FLAGS),
  delete: new Set([...COMMON_FLAGS, "collection"]),
  get: new Set(COMMON_FLAGS),
  activity: new Set([...COMMON_FLAGS, "collection", "cursor", "max-items", "max-pages"]),
  sync: new Set([...COMMON_FLAGS, ...STORAGE_FLAGS, "collection", "full-sync", "refresh-existing", "download-media", "hydrate-metrics", "max-items", "max-pages"]),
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

  const allowed = ALLOWED_FLAGS[command];
  if (!allowed) {
    throw new PubKitError("args.invalid", `Unknown bluesky command "${command}". Run "pubkit bluesky --help".`);
  }

  if (rest.includes("-h") || rest.includes("--help")) {
    ctx.writeStderr(BSKY_HELP.trimEnd());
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
    "dry-run": { type: "boolean" },
    "no-file-check": { type: "boolean" },
    file: { type: "string" },
    "delay-ms": { type: "string" },
    collection: { type: "string" },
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
    const check = new BlueskyClient({
      credentials: { format: "pubkit/bluesky-credentials@1", account: { did: "did:plc:dryrun" } },
    }).validateThread(items as BlueskyPostInput[], { checkFiles: !v["no-file-check"] });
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
      const receipt = await client.thread(items as BlueskyPostInput[], {
        delayMs: intOpt(v["delay-ms"], "delay-ms"),
        signal: ctx.signal,
      });
      ctx.writeStdout(receipt);
      return exitCodeForThreadReceipt(receipt);
    }
    case "repost": {
      rejectExtraPositionals(pos, 2, "bluesky repost");
      if (!pos[0] || !pos[1]) {
        throw new PubKitError("args.invalid", "repost requires <at-uri> <cid>.");
      }
      ctx.writeStdout(await client.repost({ uri: pos[0], cid: pos[1] }, ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "delete": {
      rejectExtraPositionals(pos, 1, "bluesky delete");
      if (!pos[0]) throw new PubKitError("args.invalid", "delete requires <at-uri|rkey>.");
      ctx.writeStdout(await client.delete(pos[0], v.collection, ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "get": {
      if (pos.length === 0) throw new PubKitError("args.invalid", "get requires at least one AT-URI.");
      ctx.writeStdout(await client.getPosts(pos, ctx.signal));
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "activity": {
      rejectExtraPositionals(pos, 0, "bluesky activity");
      ctx.writeStdout(
        await client.listRepoRecords(v.collection, {
          cursor: v.cursor,
          maxItems: intOpt(v["max-items"], "max-items", { min: 1 }),
          maxPages: intOpt(v["max-pages"], "max-pages", { min: 1 }),
          signal: ctx.signal,
        }),
      );
      return CLI_EXIT_CODES.SUCCESS;
    }
    case "sync": {
      rejectExtraPositionals(pos, 0, "bluesky sync");
      const storage = parseStorage(v as Record<string, unknown>);
      const result = await client.sync(storage, {
        collection: v.collection,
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
