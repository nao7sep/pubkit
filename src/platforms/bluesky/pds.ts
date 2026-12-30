/**
 * AT Protocol identity resolution, HTTPS-enforced custom PDS discovery, AT-URI parsing,
 * TID generation, and local JWT expiry decoding.
 */

import { PubKitError, type HttpTransport } from "../../core/index.ts";

export interface ParsedAtUri {
  repo: string;
  collection: string;
  rkey: string;
}

const AT_URI_RE = /^at:\/\/([^/]+)\/([^/]+)\/([^/]+)$/;

export function parseAtUri(uri: string): ParsedAtUri {
  const match = AT_URI_RE.exec(uri.trim());
  if (!match) {
    throw new PubKitError("args.invalid", `Invalid AT-URI: "${uri}" (expected at://<did>/<collection>/<rkey>).`);
  }
  return {
    repo: match[1]!,
    collection: match[2]!,
    rkey: match[3]!,
  };
}

export function assertHttpsPdsEndpoint(endpoint: string): string {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new PubKitError("args.invalid", `Invalid PDS endpoint URL: "${endpoint}"`);
  }
  if (parsed.protocol !== "https:") {
    throw new PubKitError(
      "auth.failed",
      `Refusing to send Bluesky credentials to non-HTTPS PDS endpoint: "${endpoint}"`,
    );
  }
  return endpoint.replace(/\/+$/, "");
}

export function isBlueskyHostedPds(pdsEndpoint: string): boolean {
  try {
    const host = new URL(pdsEndpoint).hostname.toLowerCase();
    return host === "bsky.social" || host.endsWith(".host.bsky.network");
  } catch {
    return false;
  }
}

export function isBlueskyEntrywayHost(pdsEndpoint: string): boolean {
  try {
    return new URL(pdsEndpoint).hostname.toLowerCase() === "bsky.social";
  } catch {
    return false;
  }
}

export interface ResolvedIdentity {
  did: string;
  handle: string;
  pdsEndpoint: string;
}

export async function resolveHandleToDid(
  handle: string,
  http: HttpTransport,
  publicApiUrl: string,
  signal?: AbortSignal,
): Promise<string> {
  const clean = handle.replace(/^@/, "").trim();
  const url = `${publicApiUrl.replace(/\/+$/, "")}/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(clean)}`;
  const res = await http.requestJson<Record<string, unknown>>(url, { method: "GET", signal });
  if (res.status === 400 || res.status === 404) {
    throw new PubKitError("api.notFound", `Failed to resolve Bluesky handle "${clean}" (HTTP ${res.status}).`, {
      httpStatus: res.status,
      rateLimit: res.rateLimit,
    });
  }
  if (res.status === 429) {
    throw new PubKitError("api.rateLimited", `Rate limited resolving Bluesky handle "${clean}" (429).`, {
      httpStatus: 429,
      rateLimit: res.rateLimit,
    });
  }
  if (res.status < 200 || res.status >= 300 || typeof res.data?.["did"] !== "string") {
    throw new PubKitError("api.http", `Failed to resolve Bluesky handle "${clean}" (HTTP ${res.status}).`, {
      httpStatus: res.status,
      rateLimit: res.rateLimit,
    });
  }
  return res.data["did"];
}

export async function resolveDidDocument(
  did: string,
  http: HttpTransport,
  plcDirectoryUrl: string,
  signal?: AbortSignal,
): Promise<{ pdsEndpoint: string; handle?: string; alsoKnownAs: string[] }> {
  let docUrl: string;
  if (did.startsWith("did:plc:")) {
    docUrl = `${plcDirectoryUrl.replace(/\/+$/, "")}/${encodeURIComponent(did)}`;
  } else if (did.startsWith("did:web:")) {
    const domain = did.slice("did:web:".length);
    if (!domain || /[/?#\s]/.test(domain)) {
      throw new PubKitError("args.invalid", `Invalid did:web identifier: "${did}"`);
    }
    docUrl = `https://${domain}/.well-known/did.json`;
  } else {
    throw new PubKitError("args.invalid", `Unsupported DID method: "${did}"`);
  }

  const res = await http.requestJson<Record<string, unknown>>(docUrl, { method: "GET", signal });
  if (res.status < 200 || res.status >= 300 || !res.data || typeof res.data !== "object") {
    throw new PubKitError("api.notFound", `Failed to fetch DID document for "${did}" (HTTP ${res.status}).`, {
      httpStatus: res.status,
    });
  }

  const services = Array.isArray(res.data["service"])
    ? (res.data["service"] as Array<Record<string, unknown>>)
    : [];
  const pds = services.find(
    (s) =>
      (s["id"] === "#atproto_pds" || String(s["id"]).endsWith("#atproto_pds")) &&
      s["type"] === "AtprotoPersonalDataServer" &&
      typeof s["serviceEndpoint"] === "string",
  );
  if (!pds) {
    throw new PubKitError("api.notFound", `DID document for "${did}" has no #atproto_pds serviceEndpoint.`);
  }

  const pdsEndpoint = assertHttpsPdsEndpoint(String(pds["serviceEndpoint"]));
  const aka = Array.isArray(res.data["alsoKnownAs"])
    ? (res.data["alsoKnownAs"] as unknown[]).filter((v): v is string => typeof v === "string")
    : [];
  const firstAt = aka.find((v) => v.startsWith("at://"));
  return {
    pdsEndpoint,
    handle: firstAt ? firstAt.slice("at://".length) : undefined,
    alsoKnownAs: aka,
  };
}

export function decodeJwtExpMs(jwt: string): number | null {
  const parts = jwt.split(".");
  if (parts.length < 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    return typeof payload["exp"] === "number" && Number.isFinite(payload["exp"]) ? payload["exp"] * 1000 : null;
  } catch {
    return null;
  }
}

const S32_CHARS = "234567abcdefghijklmnopqrstuvwxyz";
let lastTidTimestamp = 0;

/**
 * Generates a valid 13-character AT Protocol TID (Timestamp Identifier) for atomic `applyWrites`.
 */
export function generateTid(nowMs = Date.now(), clockId = Math.floor(Math.random() * 1024)): string {
  let micro = Math.floor(nowMs * 1000);
  if (micro <= lastTidTimestamp) {
    micro = lastTidTimestamp + 1;
  }
  lastTidTimestamp = micro;

  const value = (BigInt(micro) << 10n) | BigInt(clockId & 0x3ff);
  let out = "";
  let v = value;
  for (let i = 0; i < 13; i += 1) {
    out = S32_CHARS[Number(v & 31n)]! + out;
    v >>= 5n;
  }
  return out;
}
