/**
 * X API v2 authentication: OAuth 1.0a HMAC-SHA1 signing, OAuth 2.0 PKCE session refresh
 * with single-use rotation lock, and capability-based auth selection.
 */

import { createHmac, randomBytes } from "node:crypto";
import {
  PubKitError,
  SESSION_FORMAT,
  type HttpTransport,
  type SessionStore,
  type StoredSessionRecord,
  type XCredentials,
} from "../../core/index.ts";

export type XAuthCapability = "user-any" | "oauth2-only" | "read-any";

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
  options: { timestampSec?: number; nonce?: string; extraParams?: Record<string, string> } = {},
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
  if (options.extraParams) {
    for (const [k, v] of Object.entries(options.extraParams)) {
      pairs.push([pctEncode(k), pctEncode(v)]);
    }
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
    if (!Number.isFinite(expMs)) return true;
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

    const seedFromCreds = (): StoredSessionRecord | null =>
      o2.accessToken
        ? {
            format: SESSION_FORMAT,
            platform: "x",
            accountId: this.credentials.account?.userId ?? this.credentials.account?.username ?? "x",
            accessToken: o2.accessToken,
            refreshToken: o2.refreshToken,
            expiresAt: o2.expiresAt,
          }
        : null;

    if (!this.sessionStore) {
      const seeded = seedFromCreds();
      if (seeded && this.isSessionFresh(seeded)) {
        return seeded.accessToken;
      }
      const refreshed = await this.refreshOAuth2Token(o2.refreshToken, signal);
      return refreshed.accessToken;
    }

    const session = await this.sessionStore.ensureSession(
      (s) => this.isSessionFresh(s),
      async (current) => {
        const candidate = current ?? seedFromCreds();
        if (candidate && this.isSessionFresh(candidate)) {
          return candidate;
        }
        const refreshTok = candidate?.refreshToken ?? o2.refreshToken;
        return this.refreshOAuth2Token(refreshTok, signal);
      },
      signal,
    );
    return session.accessToken;
  }

  private async refreshOAuth2Token(
    refreshToken: string | undefined,
    signal?: AbortSignal,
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
      signal,
    });

    if (res.status < 200 || res.status >= 300) {
      throw new PubKitError("auth.failed", `X OAuth 2.0 token refresh failed (HTTP ${res.status}).`, {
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

    return {
      format: SESSION_FORMAT,
      platform: "x",
      accountId: this.credentials.account?.userId ?? this.credentials.account?.username ?? "x",
      accessToken,
      refreshToken: nextRefresh,
      issuedAt: new Date(this.now()).toISOString(),
      expiresAt: new Date(this.now() + expiresIn * 1000).toISOString(),
    };
  }
}
