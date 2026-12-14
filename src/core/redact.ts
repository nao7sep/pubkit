/**
 * Credential redaction and user-content exclusion for diagnostics, errors, and stderr.
 */

export const REDACTED = "[REDACTED]";

const SENSITIVE_QUERY_KEYS = new Set([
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

const SENSITIVE_OBJECT_KEYS = new Set([
  "accesstoken",
  "accesstokensecret",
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
  "set-cookie",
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
const BEARER_OR_BASIC_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=%-]{6,}/gi;
const BARE_OAUTH_TOKEN_RE = /\b(OAuth)\s+(?!oauth_)[A-Za-z0-9._~+/=%-]{6,}/gi;
const OAUTH_PARAM_RE = /(oauth_(?:signature|token|token_secret|consumer_key)=")([^"]+)(")/gi;

export function maskUrlCredentials(rawUrl: string, secrets: readonly string[] = []): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = REDACTED;
      parsed.password = REDACTED;
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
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
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 4) {
      out = out.split(secret).join(REDACTED);
    }
  }
  out = out.replace(OAUTH_PARAM_RE, `$1${REDACTED}$3`);
  out = out.replace(BEARER_OR_BASIC_RE, (_m, scheme: string) => `${scheme} ${REDACTED}`);
  out = out.replace(BARE_OAUTH_TOKEN_RE, (_m, scheme: string) => `${scheme} ${REDACTED}`);
  out = out.replace(
    /([?&](?:access_token|client_secret|fb_exchange_token|ig_exchange_token|refresh_token|oauth_token|oauth_signature|password|api_key|oh|oe)=)([^&\s]+)/gi,
    `$1${REDACTED}`,
  );
  return out;
}

function normalizeKeyForCheck(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9_-]/g, "");
}

export function sanitizeDiagnosticValue(
  value: unknown,
  secrets: readonly string[] = [],
  seen = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactString(value, secrets);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (value instanceof URL) return maskUrlCredentials(value.toString(), secrets);
  if (typeof value !== "object") return String(value);

  if (seen.has(value)) return "[Circular]";
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDiagnosticValue(item, secrets, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    const norm = normalizeKeyForCheck(key);
    const compact = norm.replace(/[-_]/g, "");
    if (EXCLUDED_USER_CONTENT_KEYS.has(norm) || EXCLUDED_USER_CONTENT_KEYS.has(compact)) {
      continue;
    }
    if (SENSITIVE_OBJECT_KEYS.has(norm) || SENSITIVE_OBJECT_KEYS.has(compact)) {
      out[key] = REDACTED;
      continue;
    }
    if (norm === "url" && typeof val === "string") {
      out[key] = maskUrlCredentials(val, secrets);
      continue;
    }
    out[key] = sanitizeDiagnosticValue(val, secrets, seen);
  }
  return out;
}
