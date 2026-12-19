import "server-only";

import { createSign } from "node:crypto";
import { getServiceAccount } from "@/lib/server/firebase";

// Reads Google Search Console (the Search Analytics API) with the app's Google
// service account. That account needs read access to the property in Search
// Console. The key never leaves the server; stats.omentir.com only sees rows.

const SITE = "sc-domain:omentir.com";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const QUERY_URL = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(SITE)}/searchAnalytics/query`;
const SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
/** Google answers with at most this many rows per call; longer answers are read page by page. */
export const SEARCH_PAGE_ROWS = 25_000;
const MAX_PAGES = 4;

export type SearchRow = { keys: string[]; clicks: number; impressions: number; position: number };

export type SearchRequest = {
  /** Google days, in Pacific time (YYYY-MM-DD), both included. */
  startDate: string;
  endDate: string;
  dimensions: string[];
  /** Hourly rows (the "hour" dimension). Google keeps them for about 10 days. */
  hourly?: boolean;
};

export type SearchAnswer = {
  rows: SearchRow[];
  /** The first Google day, or hour, that Google is still counting. Absent when the whole range is final. */
  firstIncompleteDate?: string;
  firstIncompleteHour?: string;
};

let token: { value: string; expiresAt: number } | null = null;

async function accessToken() {
  if (token && token.expiresAt > Date.now() + 60_000) return token.value;
  const account = getServiceAccount();
  if (!account) throw new Error("FIREBASE_SERVICE_ACCOUNT_KEY is not set, so Search Console cannot be read.");
  const now = Math.floor(Date.now() / 1000);
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iss: account.client_email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 })}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(String(account.private_key), "base64url");
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    cache: "no-store",
    signal: AbortSignal.timeout(30_000),
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${signature}` }),
  });
  const body = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string };
  if (!response.ok || !body.access_token) {
    throw new Error(`Google sign-in for Search Console failed (${response.status}): ${body.error_description ?? "no reason given"}`);
  }
  token = { value: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 };
  return token.value;
}

type Page = { rows?: SearchRow[]; metadata?: { firstIncompleteDate?: string; firstIncompleteHour?: string } };

async function readPage(request: SearchRequest, startRow: number): Promise<Page> {
  const body = JSON.stringify({
    startDate: request.startDate,
    endDate: request.endDate,
    dimensions: request.dimensions,
    // "all" and "hourly_all" include the newest numbers, which Google is still counting.
    dataState: request.hourly ? "hourly_all" : "all",
    rowLimit: SEARCH_PAGE_ROWS,
    startRow,
  });
  // Like PostHog, Google answers the occasional 429 or 5xx that clears after a short wait.
  let response: Response | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
    response = await fetch(QUERY_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${await accessToken()}`, "Content-Type": "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(60_000),
      body,
    });
    if (response.status !== 429 && response.status < 500) break;
  }
  if (!response || !response.ok) {
    const detail = response ? await response.text().catch(() => "") : "";
    throw new Error(`Search Console query failed (${response?.status ?? "no response"}): ${detail.slice(0, 300)}`);
  }
  return (await response.json()) as Page;
}

export async function searchAnalytics(request: SearchRequest): Promise<SearchAnswer> {
  const rows: SearchRow[] = [];
  let metadata: Page["metadata"];
  for (let page = 0; ; page++) {
    // Stopping quietly here would drop rows and show totals that are too low.
    if (page === MAX_PAGES) throw new Error("Search Console has more rows than this page reads. Select a shorter period.");
    const answer = await readPage(request, page * SEARCH_PAGE_ROWS);
    for (const row of answer.rows ?? []) rows.push(row);
    metadata ??= answer.metadata;
    if ((answer.rows?.length ?? 0) < SEARCH_PAGE_ROWS) break;
  }
  return { rows, firstIncompleteDate: metadata?.firstIncompleteDate, firstIncompleteHour: metadata?.firstIncompleteHour };
}
