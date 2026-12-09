# PubKit

A zero-runtime-dependency Node.js / TypeScript CLI and library for deterministic social media publishing, thread composition, curation discovery, and idempotent local archiving across four official-API platforms: **X**, **Bluesky**, **Threads**, and **Instagram**.

PubKit is built for automated pipelines, scripts, and agents that need predictable JSON output, strict offline pre-flight validation before spending API quota, partial-failure receipts on multi-post threads, and Git-friendly Canonical JSON local archives with per-post media deduplication.

> **Official APIs only:** PubKit interacts exclusively with documented official APIs. It does not scrape web sessions or automate browsers, and it ships as a source-only Node.js/TypeScript repository (no npm registry package or OS binary installer).

## Requirements

- **Node.js `>=24.15.0`** (uses built-in `fetch` and `util.parseArgs`)

## Quickstart

Clone, install dev dependencies, and build:

```bash
git clone https://github.com/nao7sep/pubkit.git
cd pubkit
npm install
npm run build
```

You can invoke the CLI directly with `node dist/cli.js` (or run `npm link` to expose `pubkit` on your `PATH`).

### 1. Run an offline validation (no credentials required)

```bash
node dist/cli.js x validate --text "Hello from PubKit!"
node dist/cli.js bluesky validate --text "Hello from PubKit!" --lang en
```

Every platform supports offline `validate` and `post --dry-run` (plus `thread --dry-run` on X, Bluesky, and Threads) to check platform-specific length rules, URL/emoji weighting, media constraints, and normalized payloads before calling any API.

### 2. Configure credentials and run authenticated commands

PubKit uses **one JSON credential file per account** (`pubkit/<platform>-credentials@1`) passed via `--credentials <path>` or `PUBKIT_<PLATFORM>_CREDENTIALS_FILE`. See [docs/credentials-format.md](docs/credentials-format.md) for exact schemas and `obf:` secret encoding.

```bash
# Inspect authenticated account
node dist/cli.js x me --credentials /path/to/x-account.json

# Publish a post (remove --dry-run to send)
node dist/cli.js bluesky post \
  --credentials /path/to/bsky-account.json \
  --session-file /path/to/bsky.session.json \
  --text "Shipping deterministic CLI tools." \
  --lang en \
  --dry-run

# Sync posts, metadata, and media into a Git-friendly local archive
node dist/cli.js threads sync \
  --credentials /path/to/threads-account.json \
  --session-file /path/to/threads.session.json \
  --dir /path/to/archive/threads
```

For the full list of commands and options on any platform, use built-in runtime help:

```bash
node dist/cli.js --help
node dist/cli.js x --help
node dist/cli.js x sync --help
```

## Supported Platforms

| Platform | Authentication | Core Capabilities | Notable Platform Limits |
| --- | --- | --- | --- |
| **X** (`x`) | OAuth 1.0a user context + optional App Bearer | `validate`, `me`, `post`, `thread`, `delete`, `get`, `sync`, `refresh-metrics`, `search` (recent & `--archive`), `list-tweets`, `resolve-user` | X API reads are billed per resource returned and writes per request; `non_public_metrics` / `organic_metrics` cover posts up to 30 days old. |
| **Bluesky** (`bluesky`) | App Password + automatic DID/PDS discovery | `validate`, `resolve`, `identity`, `post` (images), `thread` (images & local MP4 video via JSON/library), `delete`, `get`, `sync` (lossless `getBlob`), `refresh-metrics`, `search`, `feed`, `list-feed` | Pass `--session-file` to reuse JWTs and avoid login rate limits; `delete` is scoped to `app.bsky.feed.post`. |
| **Threads** (`threads`) | OAuth 2.0 + proactive 60-day token refresh | `validate`, `me`, `post`, `thread`, `delete`, `sync` (posts + replies), `refresh-metrics`, `account-insights`, `search`, `profile` | In Meta Development Mode, `search` is scoped to your own tester posts and `profile` requires App Review / Advanced Access; `saves` is unavailable (`null`). |
| **Instagram** (`instagram`) | Facebook Login (`graph.facebook.com` + `rupload.facebook.com`) | `validate`, `post` (photo + `--first-comment`, carousel, local MP4/MOV `reel`, `trial-reel`), `delete`, `sync`, `refresh-metrics` (unified `views`), `account-insights`, `discover-profile`, `hashtag-search` | `trial-reel` requires 1,000+ followers; `hashtag-search` requires Meta App Review (`Instagram Public Content Access`). |

## Local Archive Storage Layout

`sync` and `refresh-metrics` write deterministic, recursive sorted-key Canonical JSON (2-space indent, LF, trailing newline) with atomic byte-equality no-op writes so unchanged archives produce zero Git diff.

Passing `--dir <root>` derives a standard layout:

```text
<root>/
├── posts/<YYYY>/<MM>/<id>.json       # Canonical post text & structure (no volatile fetchedAt)
├── meta/<YYYY>/<MM>/<id>.json        # Volatile metrics & media records (kept separate from posts/)
├── media/<YYYY>/<MM>/<postId>.<ext>  # Flat downloaded media (<postId>-<mediaId>.<ext> when mediaId != postId)
└── sync-state.json                   # Watermarks and known IDs (account- and scope-bound)
```

Every destination can also be overridden individually (`--posts-dir`, `--metadata-dir`, `--state-file`, `--media-dir`, `--images-dir`, `--videos-dir`, `--grouping flat`, or `--no-download-media`). `posts/` and `meta/` must remain distinct directories.

## Using as a TypeScript Library

PubKit exports a unified entry point (`pubkit`) as well as per-platform subpath exports (`pubkit/x`, `pubkit/bluesky`, `pubkit/threads`, `pubkit/instagram`).

```ts
import { loadBlueskyCredentials, SessionStore } from "pubkit";
import { BlueskyClient } from "pubkit/bluesky";

const credentials = await loadBlueskyCredentials("/path/to/bsky-account.json");
const sessionStore = new SessionStore({
  platform: "bluesky",
  sessionFile: "/path/to/bsky.session.json",
});

const client = new BlueskyClient({ credentials, sessionStore });
const check = client.validatePost({ text: "Hello from PubKit!", langs: ["en"] });
if (check.valid) {
  const result = await client.sync({ dir: "/path/to/archive/bluesky" });
  console.log(result.written, result.mediaDownloaded);
}
```

## Security and Diagnostics

- **Credential hygiene:** Keep credential and `--session-file` files `chmod 600` on POSIX systems (PubKit warns on `stderr` if group or world bits are set). Rotating session tokens stay in lock-protected `--session-file` files rather than mutating static credential files.
- **Structured logging:** Pass `--log-file <path>` to append Universal JSON Lines diagnostics (`0600` on POSIX). Registered secrets, OAuth parameters, Bearer/OAuth headers, and sensitive query parameters are redacted automatically, and user post text/captions are excluded from logs.
- **Deterministic exit codes:** `0` success, `1` runtime/API error, `2` usage or validation error, `3` authentication error, `4` rate limit, `5` partial failure (e.g., mid-thread failure or per-item sync errors), `130` cancelled (`SIGINT`/`SIGTERM`).

## Documentation

- [docs/credentials-format.md](docs/credentials-format.md) — credential file schemas and `obf:` encoding for all four platforms
- [CHANGELOG.md](CHANGELOG.md) — release history

## Development

```bash
npm run typecheck   # Type-check src/ and tests/
npm run build       # Emit dist/ and mark dist/cli.js executable
npm test            # Type-check, build, and run the offline test suite
npm run test:live   # Opt-in live smoke tests (requires explicit env vars and real accounts)
```

## License

[MIT License](LICENSE) © 2026 Yoshinao Inoguchi

## Contact

- **Name:** Yoshinao Inoguchi
- **GitHub:** [nao7sep/pubkit](https://github.com/nao7sep/pubkit)
- **X:** [@nao7sep](https://x.com/nao7sep)
- **Email:** [yoshinao@inoguchi.com](mailto:yoshinao@inoguchi.com)
- **Website:** [inoguchi.com](https://inoguchi.com)
