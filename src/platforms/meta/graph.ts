/**
 * Shared Meta Graph API transport, error classification, unversioned long-lived token refresh
 * (with safe fallback to still-valid tokens on proactive refresh errors), media URL helpers,
 * and Insights metric parsing shared by Threads and Instagram adapters (SoC).
 */

import path from "node:path";
import {
  PubKitError,
  SESSION_FORMAT,
  redactString,
  type HttpTransport,
  type PlatformId,
  type RateLimitInfo,
  type SessionStore,
  type StoredSessionRecord,
} from "../../core/index.ts";

export const META_MIN_REFRESH_AGE_MS = 24 * 60 * 60 * 1000;
export const META_REFRESH_BEFORE_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Classifies Meta Graph API errors (Threads & Instagram), checking rate-limit codes BEFORE
 * HTTP 403/400 so Meta throttles (codes 4, 17, 32, 613, 80002) always exit 4 (`api.rateLimited`).
 */
export function classifyMetaGraphError(
  platformLabel: "Threads" | "Instagram",
  status: number,
  data: unknown,
  secrets: readonly string[],
  rateLimit?: RateLimitInfo,
): PubKitError {
  const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : undefined;
  const errObj =
    obj && "error" in obj && obj["error"] && typeof obj["error"] === "object"
      ? (obj["error"] as Record<string, unknown>)
      : undefined;
  const debugObj =
    obj && "debug_info" in obj && obj["debug_info"] && typeof obj["debug_info"] === "object"
      ? (obj["debug_info"] as Record<string, unknown>)
      : undefined;

  const rawMsg =
    typeof errObj?.["message"] === "string"
      ? errObj["message"]
      : typeof debugObj?.["message"] === "string"
        ? debugObj["message"]
        : `HTTP ${status}`;
  const msg = redactString(rawMsg, secrets);
  const code = typeof errObj?.["code"] === "number" ? errObj["code"] : undefined;
  const subcode = typeof errObj?.["error_subcode"] === "number" ? errObj["error_subcode"] : undefined;
  const retriable = typeof debugObj?.["retriable"] === "boolean" ? debugObj["retriable"] : undefined;

  if (subcode === 2207085) {
    return new PubKitError(
      "api.tierRestricted",
      `${platformLabel} media deletion rejected (subcode 2207085 — account or media type ineligible): ${msg}`,
      { httpStatus: status, rateLimit, details: { code, subcode } },
    );
  }
  // Check rate-limit codes BEFORE HTTP 403/400 (Meta returns 400/403 on rate limits).
  if (status === 429 || code === 4 || code === 17 || code === 32 || code === 613 || code === 80002) {
    return new PubKitError(
      "api.rateLimited",
      `${platformLabel} rate limit reached (${status}, code ${code ?? "?"}): ${msg}`,
      { httpStatus: status, rateLimit, details: { code, subcode } },
    );
  }
  if (status === 401 || code === 190) {
    return new PubKitError(
      "auth.failed",
      `${platformLabel} auth failed (${status}, code ${code ?? "?"}): ${msg}`,
      { httpStatus: status, rateLimit, details: { code, subcode } },
    );
  }
  if (status === 404 || (code === 100 && subcode === 33)) {
    return new PubKitError(
      "api.notFound",
      `${platformLabel} resource not found (${status}, code ${code ?? "?"}): ${msg}`,
      { httpStatus: status, rateLimit, details: { code, subcode } },
    );
  }
  if (
    subcode === 2108006 ||
    (code === 10 && /not enough viewers|posted before the account was converted/i.test(msg))
  ) {
    return new PubKitError(
      "api.http",
      `${platformLabel} insights unavailable (${status}, code ${code ?? "?"}): ${msg}`,
      { httpStatus: status, rateLimit, details: { code, subcode, insightsUnavailable: true } },
    );
  }
  if (status === 403 || code === 10 || code === 200) {
    return new PubKitError(
      "auth.scopeMissing",
      `${platformLabel} permission/scope error (${status}, code ${code ?? "?"}): ${msg}`,
      { httpStatus: status, rateLimit, details: { code, subcode } },
    );
  }
  return new PubKitError(
    "api.http",
    `${platformLabel} API error (${status}, code ${code ?? "?"}): ${msg}`,
    { httpStatus: status, rateLimit, details: { code, subcode, ...(retriable !== undefined ? { retriable } : {}) } },
  );
}

export function extFromMediaUrl(kind: "image" | "video", url?: string): string {
  if (url) {
    try {
      const ext = path.extname(new URL(url).pathname).toLowerCase().replace(/^\./, "");
      if (["jpg", "jpeg", "png", "webp", "gif", "mp4", "mov"].includes(ext)) {
        return ext === "jpeg" ? "jpg" : ext;
      }
    } catch {
      // ignore invalid URL
    }
  }
  return kind === "video" ? "mp4" : "jpg";
}

export function parseMetaInsightsMap(data: unknown): Map<string, number> {
  const values = new Map<string, number>();
  const rows =
    data && typeof data === "object" && Array.isArray((data as Record<string, unknown>)["data"])
      ? ((data as Record<string, unknown>)["data"] as Array<{
          name?: string;
          values?: Array<{ value?: number }>;
          total_value?: { value?: number };
        }>)
      : [];
  for (const entry of rows) {
    if (!entry.name) continue;
    const val = entry.total_value?.value ?? entry.values?.[0]?.value;
    if (typeof val === "number") values.set(entry.name, val);
  }
  return values;
}

export function isMetaSessionExpired(
  session: StoredSessionRecord | null,
  nowMs: number,
): boolean {
  if (!session?.expiresAt) return false;
  const expMs = Date.parse(session.expiresAt);
  return Number.isFinite(expMs) && nowMs >= expMs;
}

export function needsMetaProactiveRefresh(
  session: StoredSessionRecord | null,
  nowMs: number,
): boolean {
  if (!session?.accessToken) return false;
  const expMs = session.expiresAt ? Date.parse(session.expiresAt) : NaN;
  if (!Number.isFinite(expMs) || nowMs >= expMs) return false;
  // When issuedAt is omitted, assume token may already be >=24h old once inside the 7-day expiry window.
  const issuedMs = session.issuedAt ? Date.parse(session.issuedAt) : NaN;
  if (Number.isFinite(issuedMs) && nowMs - issuedMs < META_MIN_REFRESH_AGE_MS) {
    return false;
  }
  return expMs - nowMs <= META_REFRESH_BEFORE_EXPIRY_MS;
}

/**
 * Resolves the active Meta access token:
 * - Prefers whichever of stored session vs credentials has the later expiry (so updated credentials
 *   are never shadowed by an expired session file, fixing P1).
 * - Proactively refreshes inside the 7-day window via unversioned `/refresh_access_token` (fixing P22),
 *   and if proactive refresh fails while the current token is still valid, warns & falls back to the
 *   unexpired token instead of blocking all calls (fixing P2).
 */
export async function resolveMetaAccessToken(params: {
  platform: PlatformId;
  platformLabel: "Threads" | "Instagram";
  grantType: "th_refresh_token" | "ig_refresh_token";
  allowRefresh: boolean;
  accountId: string;
  authMode?: string;
  credentialsAuth: { accessToken: string; issuedAt?: string; expiresAt?: string };
  graphBaseUrl: string;
  http: HttpTransport;
  sessionStore: SessionStore;
  now: () => number;
  onProactiveRefreshFailure?: (err: unknown) => void;
  signal?: AbortSignal;
}): Promise<string> {
  const existing = await params.sessionStore.load();
  const credSession: StoredSessionRecord = {
    format: SESSION_FORMAT,
    platform: params.platform,
    accountId: params.accountId,
    ...(params.authMode ? { authMode: params.authMode } : {}),
    accessToken: params.credentialsAuth.accessToken,
    ...(params.credentialsAuth.issuedAt ? { issuedAt: params.credentialsAuth.issuedAt } : {}),
    ...(params.credentialsAuth.expiresAt ? { expiresAt: params.credentialsAuth.expiresAt } : {}),
  };

  let active = credSession;
  if (existing) {
    const existExp = existing.expiresAt ? Date.parse(existing.expiresAt) : NaN;
    const credExp = credSession.expiresAt ? Date.parse(credSession.expiresAt) : NaN;
    const nowMs = params.now();
    // Prefer session only if it is not expired (or expires later than credentials).
    if (!Number.isFinite(existExp) || existExp > nowMs) {
      if (!Number.isFinite(credExp) || !Number.isFinite(existExp) || existExp >= credExp) {
        active = existing;
      }
    }
  }

  params.http.addSecrets([active.accessToken]);

  if (!params.allowRefresh || !needsMetaProactiveRefresh(active, params.now())) {
    return active.accessToken;
  }

  try {
    const refreshed = await params.sessionStore.ensureSession(
      (s) => {
        if (!s?.accessToken) return false;
        const nowMs = params.now();
        return !isMetaSessionExpired(s, nowMs) && !needsMetaProactiveRefresh(s, nowMs);
      },
      async (current) => {
        const nowMs = params.now();
        const tokenToRefresh =
          current?.accessToken && !isMetaSessionExpired(current, nowMs)
            ? current.accessToken
            : active.accessToken;
        const next = await refreshMetaLongLivedToken({
          platform: params.platform,
          platformLabel: params.platformLabel,
          grantType: params.grantType,
          accountId: params.accountId,
          authMode: params.authMode,
          graphBaseUrl: params.graphBaseUrl,
          currentToken: tokenToRefresh,
          http: params.http,
          now: params.now,
          signal: params.signal,
        });
        params.http.addSecrets([next.accessToken]);
        return next;
      },
      params.signal,
    );
    return refreshed.accessToken;
  } catch (err) {
    // Token is still unexpired (we only attempt proactive refresh before expMs); fall back safely.
    params.onProactiveRefreshFailure?.(err);
    return active.accessToken;
  }
}

export async function refreshMetaLongLivedToken(params: {
  platform: PlatformId;
  platformLabel: "Threads" | "Instagram";
  grantType: "th_refresh_token" | "ig_refresh_token";
  accountId: string;
  authMode?: string;
  graphBaseUrl: string;
  currentToken: string;
  http: HttpTransport;
  now: () => number;
  signal?: AbortSignal;
}): Promise<StoredSessionRecord> {
  const unversionedHost = params.graphBaseUrl.replace(/\/v\d+\.\d+$/, "");
  const sp = new URLSearchParams({
    grant_type: params.grantType,
    access_token: params.currentToken,
  });
  const res = await params.http.requestJson<{ access_token?: string; expires_in?: number }>(
    `${unversionedHost}/refresh_access_token?${sp.toString()}`,
    { method: "GET", signal: params.signal },
  );
  if (res.status < 200 || res.status >= 300 || !res.data?.access_token) {
    throw classifyMetaGraphError(
      params.platformLabel,
      res.status,
      res.data,
      params.http.getSecrets(),
      res.rateLimit,
    );
  }
  const nowMs = params.now();
  const expiresInSec = res.data.expires_in ?? 60 * 24 * 60 * 60;
  return {
    format: SESSION_FORMAT,
    platform: params.platform,
    accountId: params.accountId,
    ...(params.authMode ? { authMode: params.authMode } : {}),
    accessToken: res.data.access_token,
    issuedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + expiresInSec * 1000).toISOString(),
  };
}

export async function requestMetaGraph<T>(params: {
  platformLabel: "Threads" | "Instagram";
  graphBaseUrl: string;
  method: "GET" | "POST" | "DELETE";
  endpoint: string;
  token: string;
  queryOrBody?: Record<string, string>;
  http: HttpTransport;
  signal?: AbortSignal;
}): Promise<{ data: T; rateLimit?: RateLimitInfo }> {
  const cleanPath = params.endpoint.startsWith("/") ? params.endpoint : `/${params.endpoint}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${params.token}`,
  };
  let url = `${params.graphBaseUrl}${cleanPath}`;
  let body: string | undefined;

  if (params.queryOrBody && Object.keys(params.queryOrBody).length > 0) {
    const sp = new URLSearchParams(params.queryOrBody);
    if (params.method === "GET" || params.method === "DELETE") {
      url += (url.includes("?") ? "&" : "?") + sp.toString();
    } else {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = sp.toString();
    }
  }

  const res = await params.http.requestJson<T>(url, {
    method: params.method,
    headers,
    body,
    signal: params.signal,
  });
  if (res.status < 200 || res.status >= 300) {
    throw classifyMetaGraphError(
      params.platformLabel,
      res.status,
      res.data,
      params.http.getSecrets(),
      res.rateLimit,
    );
  }
  return { data: res.data, rateLimit: res.rateLimit };
}
