/**
 * Thin CLI adapter for `pubkit bluesky <command> [options]`.
 */

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  CLI_EXIT_CODES,
  PubKitError,
  SessionStore,
  loadBlueskyCredentials,
  type StorageGrouping,
  type StorageLayout,
} from "../../core/index.ts";
import type { PlatformCliContext } from "../../cli.ts";
import { BlueskyClient } from "./client.ts";
import type { BlueskyImageInput, BlueskyPostInput } from "./types.ts";
import { validateBlueskyPost } from "./validate.ts";

const BSKY_HELP = `PubKit Bluesky / AT Protocol commands

Usage:
  pubkit bluesky <command> [options]

Commands:
  validate             Validate graphemes, UTF-8 bytes, facets, and embeds offline
  resolve <handle>     Resolve handle -> DID
  identity             Resolve account DID and custom #atproto_pds endpoint
  post                 Publish a single post (--dry-run validates without sending)
  thread               Publish a pre-validated self-reply thread from JSON file
  delete <uri|rkey>    Delete a record by AT-URI or rkey
  get <at-uri...>      Fetch 1–25 hydrated posts + engagement metrics
  activity             List authoritative raw repo records via listRecords
  sync                 Idempotent Canonical JSON sync + lossless getBlob media archival
  refresh-metrics      Refresh engagement metrics in batches of 25 AT-URIs
  search <query>       Search Bluesky posts
  feed <url|at-uri>    Fetch posts from a custom feed generator
  list-feed <at-uri>   Fetch posts from a Bluesky list

Common options:
  --credentials <path>   Path to pubkit/bluesky-credentials@1 JSON (or PUBKIT_BLUESKY_CREDENTIALS_FILE)
  --session-file <path>  Optional lock-protected JWT session cache (recommended!)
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
  const sessionFile = typeof values["session-file"] === "string" ? values["session-file"] : undefined;
  const sessionStore = sessionFile
    ? new SessionStore({
        platform: "bluesky",
        sessionFile,
        onWarn: (w) => ctx.writeStderr(`Warning: ${w}`),
      })
    : undefined;
  const timeoutMs = intOpt(typeof values["timeout-ms"] === "string" ? values["timeout-ms"] : undefined, "timeout-ms");
  return new BlueskyClient({ credentials, sessionStore, timeoutMs, logger: ctx.logger });
}

function parseImages(images?: string[], alts?: string[]): BlueskyImageInput[] | undefined {
  if (!images || images.length === 0) return undefined;
  return images.map((p, idx) => ({ path: p, alt: alts?.[idx] ?? "" }));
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

export async function runBlueskyCli(ctx: PlatformCliContext): Promise<number> {
  const [command, ...rest] = ctx.args;
  if (!command || command === "-h" || command === "--help") {
    ctx.writeStderr(BSKY_HELP.trimEnd());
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

  if (command === "validate") {
    const text = await readTextOption(v.text, v["text-file"]);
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

  const client = await buildClient(v, ctx);
  try {
    switch (command) {
      case "resolve": {
        if (!pos[0]) throw new PubKitError("args.invalid", "resolve requires <handle>.");
        ctx.writeStdout({ handle: pos[0], did: await client.resolveHandle(pos[0], ctx.signal) });
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "identity": {
        ctx.writeStdout(await client.resolveIdentity(ctx.signal));
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "post": {
        const text = await readTextOption(v.text, v["text-file"]);
        const input: BlueskyPostInput = {
          text,
          langs: v.lang,
          tags: v.tag,
          images: parseImages(v.image, v.alt),
        };
        if (v["dry-run"]) {
          const check = client.validatePost(input, { checkFiles: !v["no-file-check"] });
          ctx.writeStdout({ dryRun: true, validation: check, input: { ...input, text: check.normalizedText } });
          return check.valid ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.USAGE_OR_VALIDATION;
        }
        ctx.writeStdout(await client.post(input, ctx.signal));
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "thread": {
        const threadFile = v.file ?? pos[0];
        if (!threadFile) throw new PubKitError("args.invalid", "thread requires --file <items.json>.");
        const items = JSON.parse(await readFile(threadFile, "utf8")) as BlueskyPostInput[];
        if (!Array.isArray(items)) throw new PubKitError("args.invalid", "Thread file must be a JSON array.");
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
        ctx.writeStdout(
          await client.listRepoRecords(v.collection, {
            cursor: v.cursor,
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
            collection: v.collection,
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
            sort: v.sort as "top" | "latest" | undefined,
            since: v.since,
            until: v.until,
            author: v.author,
            domain: v.domain,
            tags: v.tag,
            cursor: v.cursor,
            maxItems: intOpt(v["max-items"], "max-items"),
            maxPages: intOpt(v["max-pages"], "max-pages"),
            signal: ctx.signal,
          }),
        );
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "feed": {
        if (!pos[0]) throw new PubKitError("args.invalid", "feed requires <bsky-feed-url|at-uri>.");
        ctx.writeStdout(
          await client.getFeed(pos[0], {
            cursor: v.cursor,
            maxItems: intOpt(v["max-items"], "max-items"),
            maxPages: intOpt(v["max-pages"], "max-pages"),
            signal: ctx.signal,
          }),
        );
        return CLI_EXIT_CODES.SUCCESS;
      }
      case "list-feed": {
        if (!pos[0]) throw new PubKitError("args.invalid", "list-feed requires <list-at-uri>.");
        ctx.writeStdout(
          await client.getListFeed(pos[0], {
            cursor: v.cursor,
            maxItems: intOpt(v["max-items"], "max-items"),
            maxPages: intOpt(v["max-pages"], "max-pages"),
            signal: ctx.signal,
          }),
        );
        return CLI_EXIT_CODES.SUCCESS;
      }
      default:
        throw new PubKitError("args.invalid", `Unknown bluesky command "${command}". Run "pubkit bluesky --help".`);
    }
  } finally {
    client.close();
  }
}
