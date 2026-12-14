# PubKit

A Node.js / TypeScript CLI and library for deterministic social media publishing, thread composition, curation discovery, batteries-included media sanitization, and idempotent local archiving across four official-API platforms: **X**, **Bluesky**, **Threads**, and **Instagram**.

PubKit is built for automated pipelines, scripts, and agents that need predictable JSON output, strict offline pre-flight validation before spending API quota, partial-failure receipts on multi-post threads, automatic privacy-safe media preparation, and Git-friendly Canonical JSON local archives with per-post media deduplication.

> **Official APIs only:** PubKit talks directly to documented official HTTP APIs across all four platforms—no web scraping, no browser automation, and no sprawling per-platform SDK dependency trees. PubKit ships both as standalone portable CLI archives (macOS Apple Silicon and Windows x64) and as a Node.js/TypeScript source repository.

## Why PubKit?

Platform SDKs (where they even exist—Threads and Instagram lack official Node publishing SDKs) wrap raw endpoints, leaving every script or agent to rebuild the operational safeguards around them. PubKit focuses strictly on the publishing, curation, and archiving layer with consistent cross-platform guarantees:

- **Direct, minimal official-API coverage:** One thin HTTP transport across X, Bluesky, Threads, and Instagram with structured error codes, secret redaction, timeout/abort propagation, and rate-limit parsing.
- **Offline pre-flight validation:** Catch weighted character limits, X Pay-Per-Use URL surcharges, Bluesky grapheme/byte/facet rules, and Meta aspect-ratio/hashtag constraints via `validate` or `--dry-run` before touching any API.
- **Batteries-included outbound media sanitization:** Local images and videos are automatically cleaned and sized before upload (using bundled `sharp` and pure-GPLv3 FFmpeg `9.1`, with no OS-installed FFmpeg required), while leaving source files on disk untouched.
- **Pre-validated threads with partial-failure receipts:** Multi-post threads validate text, facets, and constraints across all items before post #1 and return structured partial-completion receipts if a later post fails; rotating OAuth/JWT tokens use process-locked atomic `--session-file` storage.
- **Git-friendly idempotent local sync:** `sync` and `refresh-metrics` write recursive sorted-key Canonical JSON with byte-equality no-op writes and zero-HTTP media deduplication (`media_key`, `cid`, `media_id`).

## Quickstart

### Option A: Standalone Portable Binary (No Node.js Required)

Download the portable archive for your platform from [GitHub Releases](https://github.com/nao7sep/pubkit/releases/latest):

- **macOS (Apple Silicon, `arm64`):** `pubkit-<version>-mac.zip`
- **Windows (`x64`):** `pubkit-<version>-win.zip`

Each archive is self-contained (`pubkit` / `pubkit.exe`, bundled pure-GPLv3 `ffmpeg` `9.1`, and `sharp`).

> **First-launch security notice (unsigned builds):** Release binaries are **unsigned** (ad-hoc signed on macOS; no Apple Developer ID or Windows Authenticode certificate).
> - **macOS:** After extracting, clear Gatekeeper quarantine on the extracted directory (`xattr -dr com.apple.quarantine pubkit-<version>-mac`), or run `./pubkit` once and click **Open Anyway** under **System Settings → Privacy & Security**.
> - **Windows:** If Microsoft Defender SmartScreen warns on first launch, click **More info** → **Run anyway**.

Extract the archive and run directly from the extracted folder:

```bash
./pubkit --help
./pubkit x validate --text "Hello from PubKit!"
```

On Windows PowerShell:

```powershell
.\pubkit.exe --help
.\pubkit.exe x validate --text "Hello from PubKit!"
```

### Option B: From Source (Node.js / TypeScript)

Source builds require:

- **Node.js `>=24.15.0`** (uses built-in `fetch` and `util.parseArgs`; an official **Node.js `>=26`** build with `--build-sea` support is required for `npm run package:binary`).
- Sibling checkout of [`appkit-ts`](https://github.com/nao7sep/appkit-ts) beside `pubkit` (`file:../appkit-ts`).

Clone both repositories side by side, build `appkit-ts`, install dependencies, fetch the pinned pure-GPLv3 FFmpeg `9.1` binary (~29 MB zip on macOS Apple Silicon / ~119 MB zip on Windows x64, SHA-256 verified and cached locally; supported build targets are `darwin-arm64` and `win32-x64`), and build `pubkit`:

```bash
git clone https://github.com/nao7sep/appkit-ts.git
git clone https://github.com/nao7sep/pubkit.git
cd appkit-ts && npm install && npm run build
cd ../pubkit && npm install && npm run fetch:ffmpeg && npm run build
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

## Outbound Media Sanitization and Optimization

For every platform that accepts local binary uploads (**X** images/videos, **Bluesky** images/external thumbnails/videos, and **Instagram** local Reels/carousel videos), PubKit sanitizes and optimizes media by default without modifying your original files on disk:

- **Images (`sharp`, in memory):** Bakes EXIF orientation upright, converts any embedded ICC profile (such as Display P3) into independently valid sRGB, strips all EXIF/XMP/IPTC/ICC metadata (including GPS coordinates and timestamps), bounds dimensions inside `3840 × 3840` without enlargement, and encodes as WebP (`quality 82`, `effort 4`, `smartSubsample`, `alphaQuality 100`). If the encoded WebP still exceeds the platform's hard byte cap (e.g. Bluesky `2 MB`, Bluesky external thumbnail `1 MB`, X `5 MB`), quality stays fixed at `82` while the bounding box steps down in `1/8` increments (`3360 → 2880 → 2400 → 1920 → 1440 → 960` px) until it fits. Animated GIFs and animated WebP pass through untouched, and Bluesky automatically populates `aspectRatio` from the prepared single-frame dimensions.
- **Videos (FFmpeg `9.1`, lossless stream copy):** Inspects duration and dimensions and remuxes via `-map_metadata -1 -map_metadata:s:v -1 -map_metadata:s:a -1 -map_chapters -1 -map 0:v -map 0:a? -c copy -movflags +faststart` inside a private (`0700`) temporary directory cleaned up immediately after upload, stripping global and stream-level GPS, timestamps, and non-AV telemetry tracks without re-encoding.
- **Raw opt-out (`--raw-media` / `rawMedia: true`):** Pass `--raw-media` on CLI (`post`, `thread`, `validate`) or `rawMedia: true` in library inputs to bypass resizing, color conversion, metadata stripping, and ffmpeg invocation and upload the original file bytes untouched.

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

- **Credential hygiene:** Keep credential and `--session-file` files `chmod 600` on POSIX systems (after verifying a valid PubKit format header, PubKit warns on `stderr` and automatically tightens group/world-readable files to `chmod 600`). Rotating session tokens stay in lock-protected `--session-file` files rather than mutating static credential files.
- **Structured logging:** Pass `--log-file <path>` to append Universal JSON Lines diagnostics (`0600` on POSIX). Registered secrets, OAuth parameters, Bearer/OAuth headers, and sensitive query parameters are redacted automatically, and user post text/captions are excluded from logs.
- **Deterministic exit codes:** `0` success, `1` runtime/API error, `2` usage or validation error, `3` authentication error, `4` rate limit, `5` partial failure (e.g., mid-thread failure or per-item sync errors), `130` cancelled (`SIGINT`/`SIGTERM`).

## Documentation

- [docs/credentials-format.md](docs/credentials-format.md) — credential file schemas and `obf:` encoding for all four platforms
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) — licences and source routes for bundled executables and runtime packages (`FFmpeg`, `sharp` / `libvips`, `AppKit-TS`, `Node.js`)
- [CHANGELOG.md](CHANGELOG.md) — release history

## Development

```bash
npm run fetch:ffmpeg   # Download and verify pure-GPLv3 FFmpeg 9.1 into vendor/ffmpeg/
npm run typecheck      # Type-check src/ and tests/
npm run build          # Emit dist/ and mark dist/cli.js executable
npm test               # Type-check, build, and run the offline test suite
npm run package:binary # Build standalone portable archive in dist-release/ (requires Node >=26 with --build-sea)
npm run test:live      # Opt-in live smoke tests (requires explicit env vars and real accounts)
npm run test:full      # Run both the offline suite (npm test) and opt-in live smoke tests
```

## License

[GNU General Public License v3.0 or later (GPL-3.0-or-later)](LICENSE) © 2026 Yoshinao Inoguchi — see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled FFmpeg `9.1`, `sharp` (`libvips`), `AppKit-TS`, and Node.js runtime notices and source routes.

## Contact

- **Name:** Yoshinao Inoguchi
- **GitHub:** [nao7sep/pubkit](https://github.com/nao7sep/pubkit)
- **X:** [@nao7sep](https://x.com/nao7sep)
- **Email:** [yoshinao@inoguchi.com](mailto:yoshinao@inoguchi.com)
