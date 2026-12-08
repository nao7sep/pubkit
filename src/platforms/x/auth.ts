/**
 * X API v2 authentication: OAuth 1.0a HMAC-SHA1 signing, lock-protected OAuth 2.0 PKCE
 * single-use refresh rotation, and capability-based auth selection.
 */

import { createHmac, randomBytes } from "node:crypto";
import {
  PubKitError,
  SESSION_FORMAT,
  hashCredentialSeed,
  redactString,
  type HttpTransport,
  type SessionStore,
  type StoredSessionRecord,
  type XCredentials,
} from "../../core/index.ts";

export type XAuthCapability = "user-any" | "oauth2-only" | "read-any" | "app-or-read-any";

function pctEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export interface OAuth1SigningCredentials {
  consumerKey: string;
  consumerSecret: string;
  accessToken: string;
  accessTokenSecret: string;
}

export function buildOAuth1Header(
  method: string,
  urlStr: string,
  creds: OAuth1SigningCredentials,
  options: { timestampSec?: number; nonce?: string } = {},
): string {
  const url = new URL(urlStr);
  const oauth: Record<string, string> = {
    oauth_consumer_key: creds.consumerKey,
    oauth_nonce: options.nonce ?? randomBytes(16).toString("hex"),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: String(options.timestampSec ?? Math.floor(Date.now() / 1000)),
    oauth_token: creds.accessToken,
    oauth_version: "1.0",
  };

  const pairs: Array<[string, string]> = [];
  for (const [k, v] of url.searchParams.entries()) {
    pairs.push([pctEncode(k), pctEncode(v)]);
  }
  for (const [k, v] of Object.entries(oauth)) {
    pairs.push([pctEncode(k), pctEncode(v)]);
  }

  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  const paramString = pairs.map(([k, v]) => `${k}=${v}`).join("&");
  const baseUrl = `${url.origin}${url.pathname}`;
  const baseString = `${method.toUpperCase()}&${pctEncode(baseUrl)}&${pctEncode(paramString)}`;
  const signingKey = `${pctEncode(creds.consumerSecret)}&${pctEncode(creds.accessTokenSecret)}`;
  oauth["oauth_signature"] = createHmac("sha1", signingKey).update(baseString).digest("base64");

  const headerFields = Object.keys(oauth)
    .sort()
    .map((k) => `${pctEncode(k)}="${pctEncode(oauth[k]!)}"`)
    .join(", ");
  return `OAuth ${headerFields}`;
}

export class XAuthProvider {
  private readonly credentials: XCredentials;
  private readonly baseUrl: string;
  private readonly http: HttpTransport;
  private readonly sessionStore?: SessionStore;
  private readonly sessionAccountId: string;
  private readonly now: () => number;

  constructor(options: {
    credentials: XCredentials;
    baseUrl: string;
    http: HttpTransport;
    sessionStore?: SessionStore;
    now?: () => number;
  }) {
    this.credentials = options.credentials;
    this.baseUrl = options.baseUrl;
    this.http = options.http;
    this.sessionStore = options.sessionStore;
    this.now = options.now ?? (() => Date.now());
    // Bind to immutable account/client identity (never hash rotating tokens so re-auth succeeds cleanly, N2).
    this.sessionAccountId =
      this.credentials.account?.userId ??
      this.credentials.account?.username ??
      (this.credentials.oauth2?.clientId ? `client:${this.credentials.oauth2.clientId}` : "unbound");
    if (this.sessionStore) {
      this.sessionStore.setBinding({ accountId: this.sessionAccountId });
    }
  }

  canRefreshOAuth2(capability: XAuthCapability): boolean {
    const o2 = this.credentials.oauth2;
    if (!o2?.refreshToken || !o2.clientId) return false;
    if (capability === "oauth2-only") return true;
    if (capability === "app-or-read-any") {
      return !this.credentials.app?.bearerToken;
    }
    // For read-any / user-any, oauth1 takes precedence when configured.
    return !this.credentials.oauth1;
  }

  async resolveAuthHeader(
    method: string,
    urlStr: string,
    capability: XAuthCapability,
    signal?: AbortSignal,
  ): Promise<string> {
    if (capability === "oauth2-only") {
      const token = await this.getOAuth2AccessToken(signal);
      return `Bearer ${token}`;
    }

    if (capability === "app-or-read-any") {
      if (this.credentials.app?.bearerToken) {
        return `Bearer ${this.credentials.app.bearerToken}`;
      }
      if (this.credentials.oauth2?.accessToken || this.credentials.oauth2?.refreshToken) {
        const token = await this.getOAuth2AccessToken(signal);
        return `Bearer ${token}`;
      }
      if (this.credentials.oauth1) {
        return buildOAuth1Header(method, urlStr, this.credentials.oauth1, {
          timestampSec: Math.floor(this.now() / 1000),
        });
      }
      throw new PubKitError(
        "auth.missing",
        "X credentials lack usable search authentication (app.bearerToken, oauth2, or oauth1).",
      );
    }

    if (capability === "read-any") {
      if (this.credentials.oauth1) {
        return buildOAuth1Header(method, urlStr, this.credentials.oauth1, {
          timestampSec: Math.floor(this.now() / 1000),
        });
      }
      if (this.credentials.oauth2?.accessToken || this.credentials.oauth2?.refreshToken) {
        const token = await this.getOAuth2AccessToken(signal);
        return `Bearer ${token}`;
      }
      if (this.credentials.app?.bearerToken) {
        return `Bearer ${this.credentials.app.bearerToken}`;
      }
      throw new PubKitError(
        "auth.missing",
        "X credentials lack any usable read authentication (oauth1, oauth2 user token, or app.bearerToken).",
      );
    }

    // capability === "user-any"
    if (this.credentials.oauth1) {
      return buildOAuth1Header(method, urlStr, this.credentials.oauth1, {
        timestampSec: Math.floor(this.now() / 1000),
      });
    }
    if (this.credentials.oauth2?.accessToken || this.credentials.oauth2?.refreshToken) {
      const token = await this.getOAuth2AccessToken(signal);
      return `Bearer ${token}`;
    }
    throw new PubKitError(
      "auth.missing",
      "This X command requires User Context credentials (oauth1 or oauth2 user tokens); app.bearerToken alone cannot act as a user.",
    );
  }

  private isSessionFresh(session: StoredSessionRecord | null): boolean {
    if (!session?.accessToken) return false;
    if (!session.expiresAt) return true;
    const expMs = Date.parse(session.expiresAt);
    if (!Number.isFinite(expMs)) return false;
    // Refresh proactively 2 minutes before expiry.
    return expMs - this.now() > 120_000;
  }

  private async getOAuth2AccessToken(signal?: AbortSignal): Promise<string> {
    const o2 = this.credentials.oauth2;
    if (!o2 || (!o2.accessToken && !o2.refreshToken)) {
      throw new PubKitError(
        "auth.scopeMissing",
        "This X endpoint requires OAuth 2.0 User Context tokens (oauth2.accessToken / oauth2.refreshToken).",
      );
    }

    const accountId = this.sessionAccountId;
    const credRefreshFingerprint = o2.refreshToken ? hashCredentialSeed(o2.refreshToken) : undefined;
    const seedFromCreds = (): StoredSessionRecord | null =>
      o2.accessToken
        ? {
            format: SESSION_FORMAT,
            platform: "x",
            accountId,
            accessToken: o2.accessToken,
            refreshToken: o2.refreshToken,
            credentialFingerprint: credRefreshFingerprint,
            expiresAt: o2.expiresAt,
          }
        : null;

    if (!this.sessionStore || !this.sessionStore.hasFile()) {
      const seeded = seedFromCreds();
      if (seeded && this.isSessionFresh(seeded)) {
        return seeded.accessToken;
      }
      // Refuse to burn a single-use refresh token without a durable --session-file (S1).
      throw new PubKitError(
        "auth.missing",
        "X OAuth 2.0 access token needs refresh, which consumes a single-use refresh token; pass --session-file <path> (or a file-backed SessionStore) so the rotated refresh token is persisted safely.",
      );
    }

    const session = await this.sessionStore.ensureSession(
      (s) => {
        const credsRotated = Boolean(
          credRefreshFingerprint &&
            s?.credentialFingerprint &&
            s.credentialFingerprint !== credRefreshFingerprint,
        );
        const accessOnlyCredsUpdated = Boolean(
          !o2.refreshToken && !s?.refreshToken && o2.accessToken && s?.accessToken !== o2.accessToken,
        );
        if (credsRotated || accessOnlyCredsUpdated) return false;
        // Never overwrite an already-rotated session with credSeed from the same (already-consumed) credentials file (N1).
        if (!s) return false;
        return this.isSessionFresh(s);
      },
      async (current) => {
        const credSeed = seedFromCreds();
        const credsRotated = Boolean(
          credRefreshFingerprint &&
            current?.credentialFingerprint &&
            current.credentialFingerprint !== credRefreshFingerprint,
        );
        const accessOnlyCredsUpdated = Boolean(
          !o2.refreshToken && !current?.refreshToken && o2.accessToken && current?.accessToken !== o2.accessToken,
        );
        // Only seed directly from credentials.json when no session exists yet OR when credentials.json was re-authenticated (N1).
        if (credSeed && this.isSessionFresh(credSeed) && (!current || credsRotated || accessOnlyCredsUpdated)) {
          this.http.addSecrets([credSeed.accessToken, ...(credSeed.refreshToken ? [credSeed.refreshToken] : [])]);
          return credSeed;
        }
        // When user re-authenticated and updated credentials.json with a new refreshToken, prefer it over a dead stored token (#14).
        const refreshTok = credsRotated ? o2.refreshToken : (current?.refreshToken ?? o2.refreshToken);
        return this.refreshOAuth2Token(refreshTok, accountId, credRefreshFingerprint);
      },
      signal,
    );
    this.http.addSecrets([session.accessToken, ...(session.refreshToken ? [session.refreshToken] : [])]);
    return session.accessToken;
  }

  /**
   * Reactive 401 refresh for OAuth 2.0 sessions (including credentials that omitted `expiresAt`, #14).
   * Still requires a file-backed SessionStore so single-use refresh tokens are persisted atomically.
   */
  async forceRefreshOAuth2OnUnauthorized(
    failedAccessToken: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const o2 = this.credentials.oauth2;
    if (!o2?.refreshToken || !o2.clientId) {
      throw new PubKitError("auth.failed", "X OAuth 2.0 request returned 401 and no refresh token is configured.");
    }
    if (!this.sessionStore || !this.sessionStore.hasFile()) {
      throw new PubKitError(
        "auth.missing",
        "X OAuth 2.0 access token was rejected (401) and needs refresh, which consumes a single-use refresh token; pass --session-file <path> so the rotated refresh token is persisted safely.",
      );
    }
    const credRefreshFingerprint = hashCredentialSeed(o2.refreshToken);
    const session = await this.sessionStore.ensureSession(
      (s) => Boolean(s?.accessToken) && s!.accessToken !== failedAccessToken && this.isSessionFresh(s),
      async (current) => {
        const credsRotated = Boolean(
          current?.credentialFingerprint && current.credentialFingerprint !== credRefreshFingerprint,
        );
        const refreshTok = credsRotated ? o2.refreshToken : (current?.refreshToken ?? o2.refreshToken);
        return this.refreshOAuth2Token(refreshTok, this.sessionAccountId, credRefreshFingerprint);
      },
      signal,
    );
    this.http.addSecrets([session.accessToken, ...(session.refreshToken ? [session.refreshToken] : [])]);
    return session.accessToken;
  }

  /**
   * Executes the non-repeatable single-use OAuth 2.0 token rotation WITHOUT forwarding caller
   * AbortSignal so Ctrl-C mid-flight cannot discard the newly rotated refresh token (S1).
   */
  private async refreshOAuth2Token(
    refreshToken: string | undefined,
    accountId: string,
    credentialFingerprint?: string,
  ): Promise<StoredSessionRecord> {
    const o2 = this.credentials.oauth2;
    if (!refreshToken || !o2?.clientId) {
      throw new PubKitError(
        "auth.failed",
        "X OAuth 2.0 access token is expired or missing and cannot be refreshed without oauth2.clientId and oauth2.refreshToken.",
      );
    }

    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: o2.clientId,
    });
    const headers: Record<string, string> = {
      "Content-Type": "application/x-www-form-urlencoded",
    };
    if (o2.clientSecret) {
      const basic = Buffer.from(`${o2.clientId}:${o2.clientSecret}`, "utf8").toString("base64");
      headers["Authorization"] = `Basic ${basic}`;
    }

    const res = await this.http.requestJson<Record<string, unknown>>(`${this.baseUrl}/2/oauth2/token`, {
      method: "POST",
      headers,
      body: body.toString(),
    });

    if (res.status < 200 || res.status >= 300) {
      const rawDesc =
        typeof res.data?.["error_description"] === "string" ? `: ${res.data["error_description"]}` : "";
      const safeDesc = redactString(rawDesc, this.http.getSecrets());
      if (res.status === 429) {
        throw new PubKitError("api.rateLimited", `X OAuth 2.0 token refresh rate-limited (429)${safeDesc}`, {
          httpStatus: 429,
          rateLimit: res.rateLimit,
        });
      }
      if (res.status >= 500) {
        throw new PubKitError("api.http", `X OAuth 2.0 token refresh server error (HTTP ${res.status})${safeDesc}`, {
          httpStatus: res.status,
          rateLimit: res.rateLimit,
        });
      }
      throw new PubKitError("auth.failed", `X OAuth 2.0 token refresh failed (HTTP ${res.status})${safeDesc}`, {
        httpStatus: res.status,
        rateLimit: res.rateLimit,
      });
    }

    const accessToken = typeof res.data?.["access_token"] === "string" ? res.data["access_token"] : null;
    const nextRefresh = typeof res.data?.["refresh_token"] === "string" ? res.data["refresh_token"] : refreshToken;
    const expiresIn = typeof res.data?.["expires_in"] === "number" ? res.data["expires_in"] : 7200;
    if (!accessToken) {
      throw new PubKitError("auth.failed", "X OAuth 2.0 refresh response did not contain access_token.");
    }

    this.http.addSecrets([accessToken, nextRefresh]);

    return {
      format: SESSION_FORMAT,
      platform: "x",
      accountId,
      accessToken,
      refreshToken: nextRefresh,
      ...(credentialFingerprint ? { credentialFingerprint } : {}),
      issuedAt: new Date(this.now()).toISOString(),
      expiresAt: new Date(this.now() + expiresIn * 1000).toISOString(),
    };
  }
}
