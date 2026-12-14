/**
 * Credential redaction and user-content exclusion for diagnostics, errors, and stderr.
 */

import { REDACTED, maskCredentials, sanitizeSecrets, serializeError } from "appkit-ts/core";

export { REDACTED };

const PUBKIT_SENSITIVE_QUERY_KEYS = new Set([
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
]);

const PUBKIT_SENSITIVE_OBJECT_KEYS = new Set([
  "accesstoken",
  "accesstokensecret",
  "apikey",
  "apppassword",
  "appsecret",
  "authorization",
  "bearertoken",
  "clientsecret",
  "consumersecret",
  "cookie",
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
const BEARER_OR_BASIC_PERCENT_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=%-]{6,}/gi;
const BARE_OAUTH_TOKEN_RE = /\b(OAuth)\s+(?!oauth_)[A-Za-z0-9._~+/=%-]{6,}/gi;
const OAUTH_PARAM_RE = /(oauth_(?:signature|token|token_secret|consumer_key)=")([^"]+)(")/gi;
const PUBKIT_QUERY_PARAM_RE =
  /([?&](?:access_token|client_secret|fb_exchange_token|ig_exchange_token|refresh_token|oauth_token|oauth_token_secret|oauth_signature|oauth_consumer_key|password|app_password|api_key|oh|oe)=)([^&\s]+)/gi;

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
  if (value instanceof Error) {
    const serialized = serializeError(value);
    if (value instanceof SyntaxError) {
      // Strip raw JSON parse snippets that could contain secrets.
      return stripPubKitDiagnosticFields(
        { ...serialized, message: "Invalid JSON syntax.", stack: undefined },
        secrets,
        seen,
      );
    }
    return stripPubKitDiagnosticFields(serialized, secrets, seen);
  }

  if (seen.has(value)) return "[Circular]";
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => stripPubKitDiagnosticFields(item, secrets, seen));
  }
  if (value instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [rawKey, val] of value.entries()) {
      const key = typeof rawKey === "string" ? rawKey : String(rawKey);
      const norm = normalizeKeyForCheck(key);
      const compact = norm.replace(/[-_]/g, "");
      if (EXCLUDED_USER_CONTENT_KEYS.has(norm) || EXCLUDED_USER_CONTENT_KEYS.has(compact)) {
        continue;
      }
      if (PUBKIT_SENSITIVE_OBJECT_KEYS.has(compact)) {
        out[key] = REDACTED;
        continue;
      }
      if (norm === "url" && typeof val === "string") {
        out[key] = maskUrlCredentials(val, secrets);
        continue;
      }
      out[key] = stripPubKitDiagnosticFields(val, secrets, seen);
    }
    return out;
  }
  if (value instanceof Set) {
    return [...value].map((item) => stripPubKitDiagnosticFields(item, secrets, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    const norm = normalizeKeyForCheck(key);
    const compact = norm.replace(/[-_]/g, "");
    if (EXCLUDED_USER_CONTENT_KEYS.has(norm) || EXCLUDED_USER_CONTENT_KEYS.has(compact)) {
      continue;
    }
    if (PUBKIT_SENSITIVE_OBJECT_KEYS.has(compact)) {
      out[key] = REDACTED;
      continue;
    }
    if (norm === "url" && typeof val === "string") {
      out[key] = maskUrlCredentials(val, secrets);
      continue;
    }
    out[key] = stripPubKitDiagnosticFields(val, secrets, seen);
  }
  return out;
}

export function sanitizeDiagnosticValue(
  value: unknown,
  secrets: readonly string[] = [],
): unknown {
  return sanitizeSecrets(stripPubKitDiagnosticFields(value, secrets), secrets);
}
