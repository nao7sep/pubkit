/**
 * 1-file-per-account credential loading, `obf:` decoding, format header verification,
 * POSIX permission checks, and secret-value collection for redaction.
 */

import { chmod, open, stat, type FileHandle } from "node:fs/promises";
import { PubKitError, fsError } from "./errors.ts";
import type { PlatformId } from "./types.ts";

const OBF_PREFIX = "obf:";

export function encodeObfSecret(plaintext: string): string {
  const bytes = Buffer.from(plaintext, "utf8");
  bytes.reverse();
  return `${OBF_PREFIX}${bytes.toString("base64")}`;
}

/**
 * Decodes an `obf:` value (base64 of reversed UTF-8 bytes) or accepts an unmarked plaintext string.
 * Rejects malformed `obf:` payloads by returning null.
 */
export function decodeStoredSecret(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith(OBF_PREFIX)) return trimmed;
  const payload = trimmed.slice(OBF_PREFIX.length);
  if (!payload || payload.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) {
    return null;
  }
  const bytes = Buffer.from(payload, "base64");
  if (bytes.length === 0) return null;
  bytes.reverse();
  const decoded = bytes.toString("utf8").trim();
  if (!decoded || decoded.includes("\ufffd")) return null;
  return decoded;
}

export async function tightenOpenFilePermissions(
  fh: FileHandle,
  filePath: string,
  onWarn?: (message: string) => void,
): Promise<boolean> {
  if (process.platform === "win32") return false;
  try {
    const info = await fh.stat();
    if (info.isFile() && (info.mode & 0o077) !== 0) {
      let tightened = false;
      try {
        await fh.chmod(0o600);
        tightened = true;
      } catch {
        // Best effort: report warning even if filesystem forbids chmod.
      }
      onWarn?.(
        tightened
          ? `Credential/session file "${filePath}" had group- or world-readable permissions; tightened to chmod 600.`
          : `Credential/session file "${filePath}" has group- or world-readable permissions; run chmod 600.`,
      );
      return true;
    }
  } catch {
    // Ignore stat errors; readFile surfaces real FS failures.
  }
  return false;
}

export async function warnIfLoosePosixPermissions(
  filePath: string,
  onWarn?: (message: string) => void,
): Promise<boolean> {
  if (process.platform === "win32") return false;
  try {
    const info = await stat(filePath);
    if (info.isFile() && (info.mode & 0o077) !== 0) {
      let tightened = false;
      try {
        await chmod(filePath, 0o600);
        tightened = true;
      } catch {
        // Best effort: report warning even if filesystem forbids chmod.
      }
      onWarn?.(
        tightened
          ? `Credential/session file "${filePath}" had group- or world-readable permissions; tightened to chmod 600.`
          : `Credential/session file "${filePath}" has group- or world-readable permissions; run chmod 600.`,
      );
      return true;
    }
  } catch {
    // Ignore stat errors; readFile surfaces real FS failures.
  }
  return false;
}

function asObject(value: unknown, filePath: string, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new PubKitError("store.invalid", `${label} must be a JSON object: ${filePath}`, {
      details: { path: filePath },
    });
  }
  return value as Record<string, unknown>;
}

function asOptionalObject(value: unknown, filePath: string, field: string): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  return asObject(value, filePath, `Field "${field}"`);
}

function optionalPlainString(obj: Record<string, unknown> | undefined, key: string): string | undefined {
  if (!obj) return undefined;
  const val = obj[key];
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function optionalSecret(
  obj: Record<string, unknown> | undefined,
  key: string,
  filePath: string,
  fieldPath: string,
): string | undefined {
  if (!obj || obj[key] === undefined || obj[key] === null) return undefined;
  if (typeof obj[key] === "string" && obj[key].trim() === "") return undefined;
  const decoded = decodeStoredSecret(obj[key]);
  if (decoded === null) {
    throw new PubKitError("store.invalid", `Malformed secret at "${fieldPath}" in ${filePath}`, {
      details: { path: filePath, field: fieldPath },
    });
  }
  return decoded;
}

function optionalStringArray(obj: Record<string, unknown> | undefined, key: string): string[] | undefined {
  if (!obj || obj[key] === undefined) return undefined;
  const val = obj[key];
  if (!Array.isArray(val)) return undefined;
  const items = val.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  return items.length > 0 ? items : undefined;
}

function assertCredentialFormat(raw: Record<string, unknown>, platform: PlatformId, filePath: string): void {
  const format = raw["format"];
  if (typeof format !== "string") {
    throw new PubKitError(
      "store.invalid",
      `Credential file is missing required "format" header ("pubkit/${platform}-credentials@1"): ${filePath}`,
      { details: { path: filePath } },
    );
  }
  const match = new RegExp(`^pubkit/${platform}-credentials@([1-9][0-9]*)$`).exec(format);
  if (!match) {
    throw new PubKitError(
      "store.invalid",
      `Unexpected credential format "${format}" (expected "pubkit/${platform}-credentials@1"): ${filePath}`,
      { details: { path: filePath, format } },
    );
  }
  const version = Number(match[1]);
  if (version > 1) {
    throw new PubKitError(
      "store.newerFormat",
      `Credential file uses newer unsupported format "${format}": ${filePath}`,
      { details: { path: filePath, format } },
    );
  }
}

async function readCredentialJson(
  filePath: string,
  platform: PlatformId,
  onWarn?: (message: string) => void,
): Promise<Record<string, unknown>> {
  let fh: FileHandle;
  try {
    fh = await open(filePath, "r");
  } catch (cause) {
    throw fsError(filePath, "reading credentials file", cause);
  }
  try {
    let text: string;
    try {
      text = await fh.readFile("utf8");
    } catch (cause) {
      throw fsError(filePath, "reading credentials file", cause);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Do NOT attach raw V8 SyntaxError cause, which quotes raw file fragments (potential secrets).
      throw new PubKitError("store.invalid", `Credentials file is not valid JSON: ${filePath}`, {
        details: { path: filePath },
      });
    }
    const obj = asObject(parsed, filePath, "Credentials file");
    assertCredentialFormat(obj, platform, filePath);
    // Tighten loose POSIX permissions on the exact same open FD only after format-header validation.
    await tightenOpenFilePermissions(fh, filePath, onWarn);
    return obj;
  } finally {
    await fh.close();
  }
}

export interface XCredentials {
  format: "pubkit/x-credentials@1";
  account?: {
    username?: string;
    userId?: string;
  };
  app?: {
    owner?: string;
    bearerToken?: string;
  };
  oauth1?: {
    consumerKey: string;
    consumerSecret: string;
    accessToken: string;
    accessTokenSecret: string;
  };
}

export async function loadXCredentials(
  filePath: string,
  onWarn?: (message: string) => void,
): Promise<XCredentials> {
  const raw = await readCredentialJson(filePath, "x", onWarn);
  const accRaw = asOptionalObject(raw["account"], filePath, "account");
  const appRaw = asOptionalObject(raw["app"], filePath, "app");
  const o1Raw = asOptionalObject(raw["oauth1"], filePath, "oauth1");

  const account = accRaw
    ? {
        username: optionalPlainString(accRaw, "username"),
        userId: optionalPlainString(accRaw, "userId"),
      }
    : undefined;

  const app = appRaw
    ? {
        owner: optionalPlainString(appRaw, "owner"),
        bearerToken: optionalSecret(appRaw, "bearerToken", filePath, "app.bearerToken"),
      }
    : undefined;

  let oauth1: XCredentials["oauth1"];
  if (o1Raw) {
    const consumerKey = optionalSecret(o1Raw, "consumerKey", filePath, "oauth1.consumerKey");
    const consumerSecret = optionalSecret(o1Raw, "consumerSecret", filePath, "oauth1.consumerSecret");
    const accessToken = optionalSecret(o1Raw, "accessToken", filePath, "oauth1.accessToken");
    const accessTokenSecret = optionalSecret(o1Raw, "accessTokenSecret", filePath, "oauth1.accessTokenSecret");
    if (consumerKey || consumerSecret || accessToken || accessTokenSecret) {
      if (!consumerKey || !consumerSecret || !accessToken || !accessTokenSecret) {
        onWarn?.(
          `Incomplete "oauth1" block in ${filePath}: ignoring oauth1 (all four keys are required).`,
        );
      } else {
        oauth1 = { consumerKey, consumerSecret, accessToken, accessTokenSecret };
      }
    }
  }

  const hasAnyAuth = Boolean(app?.bearerToken || oauth1);
  if (!hasAnyAuth) {
    throw new PubKitError(
      "auth.missing",
      `X credentials file ${filePath} contains no usable authentication block (app.bearerToken or oauth1).`,
      { details: { path: filePath } },
    );
  }

  return { format: "pubkit/x-credentials@1", account, app, oauth1 };
}

export interface BlueskyCredentials {
  format: "pubkit/bluesky-credentials@1";
  account: {
    handle?: string;
    did?: string;
    pdsEndpoint?: string;
  };
  auth?: {
    appPassword?: string;
  };
}

export async function loadBlueskyCredentials(
  filePath: string,
  onWarn?: (message: string) => void,
): Promise<BlueskyCredentials> {
  const raw = await readCredentialJson(filePath, "bluesky", onWarn);
  const accRaw = asOptionalObject(raw["account"], filePath, "account");
  const authRaw = asOptionalObject(raw["auth"], filePath, "auth");

  const handle = optionalPlainString(accRaw, "handle");
  const did = optionalPlainString(accRaw, "did");
  const pdsEndpoint = optionalPlainString(accRaw, "pdsEndpoint");
  if (!handle && !did) {
    throw new PubKitError(
      "store.invalid",
      `Bluesky credentials file ${filePath} requires at least "account.handle" or "account.did".`,
      { details: { path: filePath } },
    );
  }

  const appPassword = optionalSecret(authRaw, "appPassword", filePath, "auth.appPassword");
  return {
    format: "pubkit/bluesky-credentials@1",
    account: { handle, did, pdsEndpoint },
    auth: appPassword ? { appPassword } : undefined,
  };
}

export interface ThreadsCredentials {
  format: "pubkit/threads-credentials@1";
  account?: {
    username?: string;
    userId?: string;
  };
  app?: {
    appId?: string;
    appSecret?: string;
  };
  auth: {
    accessToken: string;
    issuedAt?: string;
    expiresAt?: string;
    scopes?: string[];
  };
}

export async function loadThreadsCredentials(
  filePath: string,
  onWarn?: (message: string) => void,
): Promise<ThreadsCredentials> {
  const raw = await readCredentialJson(filePath, "threads", onWarn);
  const accRaw = asOptionalObject(raw["account"], filePath, "account");
  const appRaw = asOptionalObject(raw["app"], filePath, "app");
  const authRaw = asObject(raw["auth"], filePath, 'Field "auth"');

  const accessToken = optionalSecret(authRaw, "accessToken", filePath, "auth.accessToken");
  if (!accessToken) {
    throw new PubKitError(
      "auth.missing",
      `Threads credentials file ${filePath} is missing "auth.accessToken".`,
      { details: { path: filePath } },
    );
  }

  return {
    format: "pubkit/threads-credentials@1",
    account: accRaw
      ? {
          username: optionalPlainString(accRaw, "username"),
          userId: optionalPlainString(accRaw, "userId"),
        }
      : undefined,
    app: appRaw
      ? {
          appId: optionalPlainString(appRaw, "appId"),
          appSecret: optionalSecret(appRaw, "appSecret", filePath, "app.appSecret"),
        }
      : undefined,
    auth: {
      accessToken,
      issuedAt: optionalPlainString(authRaw, "issuedAt"),
      expiresAt: optionalPlainString(authRaw, "expiresAt"),
      scopes: optionalStringArray(authRaw, "scopes"),
    },
  };
}

export interface InstagramCredentials {
  format: "pubkit/instagram-credentials@1";
  account: {
    username?: string;
    igUserId: string;
    facebookPageId?: string;
  };
  app?: {
    appId?: string;
    appSecret?: string;
  };
  auth: {
    accessToken: string;
    issuedAt?: string;
    expiresAt?: string;
    scopes?: string[];
  };
}

export async function loadInstagramCredentials(
  filePath: string,
  onWarn?: (message: string) => void,
): Promise<InstagramCredentials> {
  const raw = await readCredentialJson(filePath, "instagram", onWarn);
  if (raw["authMode"] !== undefined && raw["authMode"] !== "facebook-login") {
    throw new PubKitError(
      "store.invalid",
      `Instagram credentials file ${filePath} specifies unsupported authMode "${String(raw["authMode"])}" (PubKit supports Facebook Login only).`,
      { details: { path: filePath, authMode: raw["authMode"] } },
    );
  }
  const accRaw = asObject(raw["account"], filePath, 'Field "account"');
  const igUserId = optionalPlainString(accRaw, "igUserId");
  if (!igUserId) {
    throw new PubKitError(
      "store.invalid",
      `Instagram credentials file ${filePath} is missing "account.igUserId".`,
      { details: { path: filePath } },
    );
  }
  const appRaw = asOptionalObject(raw["app"], filePath, "app");
  const authRaw = asObject(raw["auth"], filePath, 'Field "auth"');
  const accessToken = optionalSecret(authRaw, "accessToken", filePath, "auth.accessToken");
  if (!accessToken) {
    throw new PubKitError(
      "auth.missing",
      `Instagram credentials file ${filePath} is missing "auth.accessToken".`,
      { details: { path: filePath } },
    );
  }

  return {
    format: "pubkit/instagram-credentials@1",
    account: {
      username: optionalPlainString(accRaw, "username"),
      igUserId,
      facebookPageId: optionalPlainString(accRaw, "facebookPageId"),
    },
    app: appRaw
      ? {
          appId: optionalPlainString(appRaw, "appId"),
          appSecret: optionalSecret(appRaw, "appSecret", filePath, "app.appSecret"),
        }
      : undefined,
    auth: {
      accessToken,
      issuedAt: optionalPlainString(authRaw, "issuedAt"),
      expiresAt: optionalPlainString(authRaw, "expiresAt"),
      scopes: optionalStringArray(authRaw, "scopes"),
    },
  };
}

export type AnyPlatformCredentials =
  | XCredentials
  | BlueskyCredentials
  | ThreadsCredentials
  | InstagramCredentials;

/**
 * Extracts all decoded secret strings from a credentials object for diagnostic redaction.
 */
export function collectCredentialSecrets(creds: AnyPlatformCredentials): string[] {
  const out: string[] = [];
  const push = (v?: string) => {
    if (v && v.length >= 4 && !out.includes(v)) out.push(v);
  };
  switch (creds.format) {
    case "pubkit/x-credentials@1":
      push(creds.app?.bearerToken);
      push(creds.oauth1?.consumerKey);
      push(creds.oauth1?.consumerSecret);
      push(creds.oauth1?.accessToken);
      push(creds.oauth1?.accessTokenSecret);
      break;
    case "pubkit/bluesky-credentials@1":
      push(creds.auth?.appPassword);
      break;
    case "pubkit/threads-credentials@1":
      push(creds.app?.appSecret);
      push(creds.auth.accessToken);
      break;
    case "pubkit/instagram-credentials@1":
      push(creds.app?.appSecret);
      push(creds.auth.accessToken);
      break;
  }
  return out;
}
