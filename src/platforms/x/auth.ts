/**
 * X API v2 authentication: OAuth 1.0a HMAC-SHA1 signing and optional App Bearer selection.
 */

import { createHmac, randomBytes } from "node:crypto";
import { PubKitError, type XCredentials } from "../../core/index.ts";

export type XAuthCapability = "user-any" | "read-any" | "app-or-read-any";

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
  private readonly now: () => number;

  constructor(options: { credentials: XCredentials; now?: () => number }) {
    this.credentials = options.credentials;
    this.now = options.now ?? (() => Date.now());
  }

  async resolveAuthHeader(
    method: string,
    urlStr: string,
    capability: XAuthCapability,
  ): Promise<string> {
    if (capability === "app-or-read-any") {
      if (this.credentials.app?.bearerToken) {
        return `Bearer ${this.credentials.app.bearerToken}`;
      }
      if (this.credentials.oauth1) {
        return buildOAuth1Header(method, urlStr, this.credentials.oauth1, {
          timestampSec: Math.floor(this.now() / 1000),
        });
      }
      throw new PubKitError(
        "auth.missing",
        "X credentials lack usable search authentication (app.bearerToken or oauth1).",
      );
    }

    if (capability === "read-any") {
      if (this.credentials.oauth1) {
        return buildOAuth1Header(method, urlStr, this.credentials.oauth1, {
          timestampSec: Math.floor(this.now() / 1000),
        });
      }
      if (this.credentials.app?.bearerToken) {
        return `Bearer ${this.credentials.app.bearerToken}`;
      }
      throw new PubKitError(
        "auth.missing",
        "X credentials lack any usable read authentication (oauth1 or app.bearerToken).",
      );
    }

    // capability === "user-any"
    if (this.credentials.oauth1) {
      return buildOAuth1Header(method, urlStr, this.credentials.oauth1, {
        timestampSec: Math.floor(this.now() / 1000),
      });
    }
    throw new PubKitError(
      "auth.missing",
      "This X command requires User Context OAuth 1.0a credentials (oauth1); app.bearerToken alone cannot act as a user.",
    );
  }
}
