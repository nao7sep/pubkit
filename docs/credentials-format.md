# PubKit Credential File Formats

PubKit uses **one JSON file per account** so callers select the exact target account by passing `--credentials <path>` (or setting `PUBKIT_<PLATFORM>_CREDENTIALS_FILE`) without cross-account ambiguity.

## Shared Rules

- **Versioned format header**: Every file includes `"format": "pubkit/<platform>-credentials@1"` (written first by PubKit, accepted regardless of key order on read). Unknown formats or unsupported newer major versions are rejected immediately.
- **Secret encoding**: Any secret field accepts either an `obf:` value (`obf:` followed by standard Base64 of the reversed UTF-8 byte sequence of the plaintext secret) or an unmarked plaintext string. `obf:` only prevents accidental secret-scanner matches in private repositories; protect credential files with `chmod 600` on POSIX systems (after verifying the format header, PubKit warns on `stderr` and tightens loose POSIX permissions to `chmod 600`).
- **Capability-based optional blocks**: Missing optional auth blocks never prevent a credential file from loading. Each command validates only the capability required for the operation it executes.
- **Short-lived sessions stay separate**: Rotating session tokens (Bluesky `accessJwt`/`refreshJwt`, Threads refreshed 60-day tokens) belong in a caller-supplied `--session-file` so credential files remain static.
- **Unknown metadata fields**: Extra non-reserved fields are ignored rather than rejected so callers may attach personal notes or tags safely.

## X (`pubkit/x-credentials@1`)

At least one auth block (`app.bearerToken` or `oauth1`) must be present.

```json
{
  "format": "pubkit/x-credentials@1",
  "account": {
    "username": "example",
    "userId": "1234567890"
  },
  "app": {
    "owner": "example",
    "bearerToken": "obf:..."
  },
  "oauth1": {
    "consumerKey": "obf:...",
    "consumerSecret": "obf:...",
    "accessToken": "obf:...",
    "accessTokenSecret": "obf:..."
  }
}
```

- `account` (optional): `username` and `userId` (64-bit Snowflake string).
- `app` (optional): `owner` (app billing owner handle) and `bearerToken` (used for `search --archive` and as a fallback for public read-only endpoints such as `search`, `get`, `list-tweets`, and `resolve-user` when `oauth1` is absent).
- `oauth1` (optional): complete 4-tuple (`consumerKey`, `consumerSecret`, `accessToken`, `accessTokenSecret`) for OAuth 1.0a user-context calls (`me`, `post`, `thread`, `media/upload`, `media/metadata`, `delete`, `sync`, `refresh-metrics`) and default signing for `search` (recent), `get`, `list-tweets`, and `resolve-user` when present.

## Bluesky (`pubkit/bluesky-credentials@1`)

```json
{
  "format": "pubkit/bluesky-credentials@1",
  "account": {
    "handle": "example.bsky.social",
    "did": "did:plc:..."
  },
  "auth": {
    "appPassword": "obf:..."
  }
}
```

- `account.handle` (required unless `account.did` is set): current Bluesky handle.
- `account.did` (optional, recommended): permanent DID; preferred over `handle` during PDS discovery because handles can change.
- `account.pdsEndpoint` (optional): explicit HTTPS Personal Data Server base URL for self-hosted/third-party PDS accounts only. Omit for Bluesky-hosted accounts so PubKit resolves your actual `*.host.bsky.network` shard PDS (required for video `getServiceAuth` audience matching).
- `auth.appPassword` (required for authenticated calls): revocable Bluesky App Password (never use the account's main password).

## Threads (`pubkit/threads-credentials@1`)

```json
{
  "format": "pubkit/threads-credentials@1",
  "account": {
    "username": "example",
    "userId": "1234567890"
  },
  "app": {
    "appId": "1234567890",
    "appSecret": "obf:..."
  },
  "auth": {
    "accessToken": "obf:...",
    "issuedAt": "2026-12-08T00:00:00Z",
    "expiresAt": "2027-02-06T00:00:00Z",
    "scopes": [
      "threads_basic",
      "threads_content_publish",
      "threads_read_replies",
      "threads_manage_replies",
      "threads_manage_insights",
      "threads_delete",
      "threads_keyword_search",
      "threads_profile_discovery"
    ]
  }
}
```

- `auth.accessToken` (required): Threads API OAuth 2.0 user access token.
- `auth.issuedAt` / `auth.expiresAt` (optional): UTC ISO-8601 timestamps used to schedule proactive 60-day token refreshes (Meta requires token age ≥ 24 hours and non-expired status).
- `app` (optional): Threads App ID and App Secret.

## Instagram (`pubkit/instagram-credentials@1`)

Uses Meta's Facebook Login Instagram Graph API (`graph.facebook.com` + `rupload.facebook.com`), unlocking direct local video upload for Reels/Trial Reels, Hashtag Search, Business Discovery, published media deletion, and non-expiring System User tokens.

```json
{
  "format": "pubkit/instagram-credentials@1",
  "account": {
    "username": "example",
    "igUserId": "17841400000000000",
    "facebookPageId": "1234567890"
  },
  "app": {
    "appId": "1234567890",
    "appSecret": "obf:..."
  },
  "auth": {
    "accessToken": "obf:...",
    "scopes": [
      "instagram_basic",
      "instagram_content_publish",
      "instagram_manage_comments",
      "instagram_manage_insights",
      "instagram_manage_contents",
      "pages_show_list",
      "pages_read_engagement"
    ]
  }
}
```

- `account.igUserId` (required): Instagram Professional account numeric ID string.
- `account.facebookPageId` (optional metadata): linked Facebook Page ID.
- `auth.accessToken` (required): Facebook Login Graph API access token (Page or Business Manager System User token).
