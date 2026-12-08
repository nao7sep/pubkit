# PubKit Credential File Formats

PubKit uses **one JSON file per account** so callers select the exact target account by passing `--credentials <path>` (or setting `PUBKIT_<PLATFORM>_CREDENTIALS_FILE`) without cross-account ambiguity.

## Shared Rules

- **Versioned format header**: The first key must be `"format": "pubkit/<platform>-credentials@1"`. Unknown formats or unsupported newer major versions are rejected immediately.
- **Secret encoding**: Any secret field accepts either an `obf:` value (`obf:` followed by standard Base64 of the reversed UTF-8 byte sequence of the plaintext secret) or an unmarked plaintext string. `obf:` only prevents accidental secret-scanner matches in private repositories; protect credential files with `chmod 600` on POSIX systems (PubKit warns on `stderr` when group or other permission bits are set).
- **Capability-based optional blocks**: Missing optional auth blocks never prevent a credential file from loading. Each command validates only the capability required for the operation it executes.
- **Short-lived sessions stay separate**: Rotating session tokens (such as Bluesky `accessJwt`/`refreshJwt` or rotated OAuth 2.0 tokens) belong in a caller-supplied `--session-file` so credential files remain static.
- **Unknown metadata fields**: Extra non-reserved fields are ignored rather than rejected so callers may attach personal notes or tags safely.

## X (`pubkit/x-credentials@1`)

At least one auth block (`app.bearerToken`, `oauth1`, or `oauth2`) must be present.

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
  },
  "oauth2": {
    "clientId": "obf:...",
    "clientSecret": "obf:...",
    "accessToken": "obf:...",
    "refreshToken": "obf:...",
    "expiresAt": "2026-12-08T12:00:00Z",
    "scopes": ["tweet.read", "tweet.write", "users.read", "media.write", "offline.access"]
  }
}
```

- `account` (optional): `username` and `userId` (64-bit Snowflake string).
- `app` (optional): `owner` (app billing owner handle) and `bearerToken` (public read-only endpoints).
- `oauth1` (optional): complete 4-tuple (`consumerKey`, `consumerSecret`, `accessToken`, `accessTokenSecret`) for OAuth 1.0a user-context calls (`tweets`, `media/upload`, `media/metadata`, timelines, metrics).
- `oauth2` (optional): `clientId`, optional `clientSecret`, and user tokens (`accessToken`, `refreshToken`, `expiresAt`, `scopes`) required for OAuth 2.0-only endpoints such as Bookmarks and Personalized Trends.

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
    "scopes": ["threads_basic", "threads_content_publish", "threads_read_replies", "threads_manage_replies", "threads_manage_insights", "threads_delete"]
  }
}
```

- `auth.accessToken` (required): Threads API OAuth 2.0 user access token.
- `auth.issuedAt` / `auth.expiresAt` (optional): UTC ISO-8601 timestamps used to schedule proactive 60-day token refreshes (Meta requires token age ≥ 24 hours and non-expired status).
- `app` (optional): required only when exchanging short-lived tokens for long-lived tokens.

## Instagram (`pubkit/instagram-credentials@1`)

```json
{
  "format": "pubkit/instagram-credentials@1",
  "authMode": "instagram-login",
  "account": {
    "username": "example",
    "igUserId": "17841400000000000",
    "facebookPageId": "OPTIONAL_ONLY_FOR_FACEBOOK_LOGIN"
  },
  "app": {
    "appId": "1234567890",
    "appSecret": "obf:..."
  },
  "auth": {
    "accessToken": "obf:...",
    "issuedAt": "2026-12-08T00:00:00Z",
    "expiresAt": "2027-02-06T00:00:00Z",
    "scopes": ["instagram_business_basic", "instagram_business_content_publish", "instagram_business_manage_comments", "instagram_business_manage_insights"]
  }
}
```

- `authMode` (required): `"instagram-login"` (`graph.instagram.com`, no linked Facebook Page required) or `"facebook-login"` (`graph.facebook.com`, unlocks direct resumable video upload, Hashtag Search, published media deletion, and non-expiring Page/System User tokens).
- `account.igUserId` (required): Instagram Professional account numeric ID string.
- `auth.accessToken` (required): access token matching `authMode` (`expiresAt` may be omitted for non-expiring Page or Business Manager System User tokens).
