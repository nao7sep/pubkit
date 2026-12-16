/**
 * Shared Meta Graph API transport, error classification, media URL helpers,
 * and Insights metric parsing shared by Threads and Instagram adapters.
 */

import path from "node:path";
import { PubKitError } from "../../core/errors.ts";
import type { HttpTransport } from "../../core/http.ts";
import { redactString } from "../../core/redact.ts";
import type { RateLimitInfo } from "../../core/types.ts";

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
