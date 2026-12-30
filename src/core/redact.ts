/**
 * Credential redaction and user-content exclusion for diagnostics, errors, and stderr.
 */

import { REDACTED, maskCredentials, sanitizeSecrets } from "appkit-ts/core";

export { REDACTED };

const SENSITIVE_QUERY_KEYS = [
  "access_token",
  "client_secret",
  "fb_exchange_token",
  "ig_exchange_token",
  "refresh_token",
  "oauth_token",
  "oauth_token_secret",
  "oauth_signature",
  "oauth_consumer_key",
  "password",
  "app_password",
  "api_key",
  "apikey",
  "token",
  "secret",
  "oh",
  "oe",
  "x-amz-signature",
  "x-amz-security-token",
  "signature",
] as const;

const PUBKIT_SENSITIVE_QUERY_KEYS = new Set<string>(SENSITIVE_QUERY_KEYS);

// Covers PubKit-specific keys, OAuth 1.0a keys, and spaced variants (appkit-ts strips only `-`/`_`).
// Authorization/Proxy-Authorization are handled separately in PUBKIT_AUTH_HEADER_KEYS to preserve auth schemes.
const PUBKIT_AUTH_HEADER_KEYS = new Set(["authorization", "proxyauthorization"]);
const PUBKIT_SENSITIVE_OBJECT_KEYS = new Set([
  "accesstoken",
  "accesstokensecret",
  "apikey",
  "apppassword",
  "appsecret",
  "bearertoken",
  "clientsecret",
  "consumersecret",
  "cookie",
  "oauthconsumerkey",
  "oauthsignature",
  "oauthtoken",
  "oauthtokensecret",
  "password",
  "refreshtoken",
  "refreshjwt",
  "accessjwt",
  "secret",
  "setcookie",
  "token",
]);

const EXCLUDED_USER_CONTENT_KEYS = new Set([
  "text",
  "body",
  "caption",
  "content",
  "plaintext",
  "postbody",
  "prompt",
  "transcript",
  "clipboard",
  "comment",
  "note_tweet",
  "title",
  "alttext",
  "firstcomment",
]);

// Redact Bearer/Basic tokens (including percent-encoded X bearer tokens like %2B/%2F/%3D).
// OAuth 1.0a headers use key="value" parameters handled by OAUTH_PARAM_RE so oauth_consumer_key is also redacted;
// Meta rupload uses `OAuth <bare-token>` (not followed by `=` param syntax), handled separately below.
const BEARER_OR_BASIC_PERCENT_RE = /\b(Bearer|Basic)\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=%-]{6,}/gi;
const BARE_OAUTH_TOKEN_RE = /\b(OAuth)\s+(?!oauth_)(?!\[REDACTED\])[A-Za-z0-9._~+/=%-]{6,}/gi;
const OAUTH_PARAM_RE = /(oauth_(?:signature|token|token_secret|consumer_key)=")([^"]+)(")/gi;
const PUBKIT_QUERY_PARAM_RE = new RegExp(`([?&](?:${SENSITIVE_QUERY_KEYS.join("|")})=)([^&\\s]+)`, "gi");

export function maskUrlCredentials(rawUrl: string, secrets: readonly string[] = []): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = REDACTED;
      parsed.password = REDACTED;
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (PUBKIT_SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, REDACTED);
      }
    }
    return redactString(parsed.toString(), secrets);
  } catch {
    return redactString(rawUrl, secrets);
  }
}

export function redactString(input: string, secrets: readonly string[] = []): string {
  let out = input;
  // appkit-ts masks secrets >= 8 chars; PubKit also collects 4..7-char secrets.
  const sortedSecrets = [...new Set(secrets)]
    .filter((s): s is string => typeof s === "string" && s.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const secret of sortedSecrets) {
    out = out.split(secret).join(REDACTED);
  }
  out = out.replace(OAUTH_PARAM_RE, `$1${REDACTED}$3`);
  out = out.replace(BEARER_OR_BASIC_PERCENT_RE, (_m, scheme: string) => `${scheme} ${REDACTED}`);
  out = out.replace(BARE_OAUTH_TOKEN_RE, (_m, scheme: string) => `${scheme} ${REDACTED}`);
  out = out.replace(PUBKIT_QUERY_PARAM_RE, `$1${REDACTED}`);
  return maskCredentials(out, sortedSecrets);
}

function normalizeKeyForCheck(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9_-]/g, "");
}

function safeReadProperty(obj: object, key: string): unknown {
  try {
    return (obj as Record<string, unknown>)[key];
  } catch {
    return "[unreadable]";
  }
}

function safeOwnKeys(obj: object): string[] {
  try {
    return Object.keys(obj);
  } catch {
    return [];
  }
}

function writeSanitizedEntry(
  out: Record<string, unknown>,
  key: string,
  val: unknown,
  secrets: readonly string[],
  seen: WeakSet<object>,
): void {
  if (val === undefined) return;
  const norm = normalizeKeyForCheck(key);
  const compact = norm.replace(/[-_]/g, "");
  if (EXCLUDED_USER_CONTENT_KEYS.has(norm) || EXCLUDED_USER_CONTENT_KEYS.has(compact)) {
    return;
  }
  if (PUBKIT_AUTH_HEADER_KEYS.has(compact)) {
    out[key] =
      typeof val === "string"
        ? (sanitizeSecrets({ authorization: val }, secrets) as Record<string, unknown>)["authorization"]
        : REDACTED;
    return;
  }
  if (PUBKIT_SENSITIVE_OBJECT_KEYS.has(compact)) {
    out[key] = REDACTED;
    return;
  }
  if (norm === "url" && typeof val === "string") {
    out[key] = maskUrlCredentials(val, secrets);
    return;
  }
  out[key] = stripPubKitDiagnosticFields(val, secrets, seen);
}

function stripPubKitDiagnosticFields(
  value: unknown,
  secrets: readonly string[],
  seen = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactString(value, secrets);
  if (value instanceof URL) return maskUrlCredentials(value.toString(), secrets);
  if (typeof value !== "object") return value;
  if (
    value instanceof Date ||
    value instanceof RegExp ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value)
  ) {
    return value;
  }

  if (seen.has(value)) return "[circular]";
  seen.add(value);

  if (value instanceof Error) {
    // Walk Error nodes directly so nested SyntaxError instances inside cause/errors still drop raw JSON snippets.
    const out: Record<string, unknown> = Object.create(null);
    const isSyntax = value instanceof SyntaxError;
    out["name"] = isSyntax ? "SyntaxError" : stripPubKitDiagnosticFields(safeReadProperty(value, "name"), secrets, seen);
    out["message"] = isSyntax
      ? "Invalid JSON syntax."
      : stripPubKitDiagnosticFields(safeReadProperty(value, "message"), secrets, seen);
    if (!isSyntax) {
      const stack = safeReadProperty(value, "stack");
      if (stack !== undefined) {
        out["stack"] = stripPubKitDiagnosticFields(stack, secrets, seen);
      }
    }
    for (const key of safeOwnKeys(value)) {
      if (key === "name" || key === "message" || key === "stack" || key === "cause" || key === "errors") {
        continue;
      }
      writeSanitizedEntry(out, key, safeReadProperty(value, key), secrets, seen);
    }
    if ("cause" in value) {
      const cause = safeReadProperty(value, "cause");
      if (cause !== undefined) {
        out["cause"] = stripPubKitDiagnosticFields(cause, secrets, seen);
      }
    }
    if ("errors" in value) {
      const errors = safeReadProperty(value, "errors");
      if (Array.isArray(errors)) {
        out["errors"] = errors.map((item) => stripPubKitDiagnosticFields(item, secrets, seen));
      } else if (errors === "[unreadable]") {
        out["errors"] = errors;
      }
    }
    return out;
  }

  if (Array.isArray(value)) {
    return value.map((item) => stripPubKitDiagnosticFields(item, secrets, seen));
  }

  if (value instanceof Map) {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, val] of value.entries()) {
      writeSanitizedEntry(out, String(k), val, secrets, seen);
    }
    return out;
  }

  if (value instanceof Set) {
    return [...value].map((item) => stripPubKitDiagnosticFields(item, secrets, seen));
  }

  const out: Record<string, unknown> = Object.create(null);
  for (const key of safeOwnKeys(value)) {
    writeSanitizedEntry(out, key, safeReadProperty(value, key), secrets, seen);
  }
  return out;
}

export function sanitizeDiagnosticValue(
  value: unknown,
  secrets: readonly string[] = [],
): unknown {
  return sanitizeSecrets(stripPubKitDiagnosticFields(value, secrets), secrets);
}
