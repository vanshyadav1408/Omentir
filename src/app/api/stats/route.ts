import { NextResponse, type NextRequest } from "next/server";
import {
  DEFAULT_STATS_PERIOD,
  allowedIntervals,
  defaultInterval,
  isStatsInterval,
  isStatsPeriod,
  resolveStatsRange,
} from "@/lib/stats-periods";
import { STATS_REFRESH_MS, type StatsSection } from "@/lib/stats-types";
import { BackfeedReportLimit, loadBackfeedData } from "@/lib/server/stats/backfeed";
import { statsAccess } from "@/lib/server/stats/access";
import { statsBackendConfigured, type StatsPropertyFilter } from "@/lib/server/stats/posthog-query";
import { STATS_FILTER_KEYS } from "@/lib/server/stats/queries";
import { MCP_FILTER_KEYS, loadMcpLists, loadMcpOverview } from "@/lib/server/stats/mcp";
import { loadProductApp, loadProductOverview } from "@/lib/server/stats/product";
import { loadSearchOverview, loadSearchTables } from "@/lib/server/stats/search";
import { loadAi, loadBreakdown, loadGoals, loadOverview } from "@/lib/server/stats/sections";

export const dynamic = "force-dynamic";

const SECTIONS = new Set<StatsSection>(["overview", "sources", "pages", "location", "tech", "goals", "ai", "product", "product-app", "mcp", "mcp-lists", "search", "search-tables", "backfeed"]);
// Stats update every 5 minutes, on the clock (:00, :05, :10, ...). Results are
// cached per window; the page refetches when a new window starts. The refresh
// button (?fresh=1) is the only way to get newer numbers inside a window.
// A cold PostHog query can take 10s or more, so once a window has passed the
// last answer is sent right away (marked stale) while a new one is fetched.
// Google adds search numbers about once an hour, so the two Google Search
// sections are kept for 30 minutes instead of 5.
const SEARCH_REFRESH_MS = 30 * 60_000;
const cache = new Map<string, { window: number; body: Record<string, unknown> }>();
const inFlight = new Map<string, Promise<Record<string, unknown>>>();

function refreshSection(key: string, load: () => Promise<unknown>, range: { from: Date; to: Date }, interval: string, every: number) {
  let pending = inFlight.get(key);
  if (!pending) {
    pending = load()
      .then((data) => {
        const body = {
          range: { from: range.from.toISOString(), to: range.to.toISOString() },
          interval,
          updatedAt: new Date().toISOString(),
          data,
        };
        cache.delete(key);
        cache.set(key, { window: Math.floor(Date.now() / every), body });
        if (cache.size > 200) cache.delete(cache.keys().next().value as string);
        return body;
      })
      .finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  return pending;
}

function parseFilters(raw: string | null, keys: Set<string>): StatsPropertyFilter[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((f): f is StatsPropertyFilter =>
        !!f && typeof f.key === "string" && typeof f.value === "string" && keys.has(f.key))
      .slice(0, 10);
  } catch {
    return [];
  }
}

export async function GET(request: NextRequest) {
  const access = await statsAccess();
  if (access === "signed-out") return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  if (access !== "allowed") return NextResponse.json({ error: "Not found." }, { status: 404 });
  const params = request.nextUrl.searchParams;
  const section = params.get("section") as StatsSection;
  if (section !== "backfeed" && !statsBackendConfigured()) {
    return NextResponse.json({ error: "POSTHOG_PERSONAL_API_KEY is not set on this server." }, { status: 503 });
  }

  if (!SECTIONS.has(section)) return NextResponse.json({ error: "Unknown section." }, { status: 400 });
  const periodParam = params.get("period");
  const period = isStatsPeriod(periodParam) ? periodParam : section === "backfeed" ? "30d" : DEFAULT_STATS_PERIOD;
  const backfeed = section === "backfeed";
  const rawOffset = Math.min(Math.max(Number(params.get("offset")) || 0, 0), 500);
  const offset = backfeed ? (period === "all" ? 0 : Math.floor(rawOffset)) : rawOffset;
  const window = Math.floor(Date.now() / STATS_REFRESH_MS);
  const range = resolveStatsRange(period, offset, window * STATS_REFRESH_MS);
  const requested = params.get("interval");
  const allowed = allowedIntervals(range.from, range.to);
  const picked = isStatsInterval(requested) && allowed.includes(requested) ? requested : defaultInterval(period);
  const product = section === "product" || section === "product-app";
  const mcp = section === "mcp" || section === "mcp-lists";
  const search = section === "search" || section === "search-tables";
  // Google has nothing finer than hours.
  const interval = backfeed ? defaultInterval(period) : search && picked === "minute" ? "hour" : picked;
  const every = search ? SEARCH_REFRESH_MS : STATS_REFRESH_MS;
  const filters = product || search || backfeed ? [] : parseFilters(params.get("filters"), mcp ? MCP_FILTER_KEYS : STATS_FILTER_KEYS);

  const key = JSON.stringify([section, period, offset, interval, filters]);
  const load = () =>
    backfeed ? loadBackfeedData(range)
    : section === "product" ? loadProductOverview(range, interval)
    : section === "product-app" ? loadProductApp(range, interval)
    : section === "mcp" ? loadMcpOverview(range, interval, filters)
    : section === "mcp-lists" ? loadMcpLists(range, filters)
    : section === "search" ? loadSearchOverview(range, interval)
    : section === "search-tables" ? loadSearchTables(range)
    : section === "overview" ? loadOverview(range, interval, filters)
    : section === "goals" ? loadGoals(range, interval, filters)
    : section === "ai" ? loadAi(range, interval, filters)
    : loadBreakdown(section, range, filters);

  const hit = cache.get(key);
  if (hit && params.get("fresh") !== "1") {
    if (hit.window === Math.floor(Date.now() / every)) return NextResponse.json(hit.body);
    // A stale response starts a polling loop. A failed Backfeed scan would
    // keep spending the read budget on each poll.
    if (!backfeed) {
      refreshSection(key, load, range, interval, every).catch((error) => console.error("[stats] background refresh failed", section, error));
      return NextResponse.json({ ...hit.body, stale: true });
    }
  }

  try {
    return NextResponse.json(await refreshSection(key, load, range, interval, every));
  } catch (error) {
    if (backfeed && error instanceof BackfeedReportLimit) {
      return NextResponse.json({ error: error.message, ...(error.busy ? { busy: true } : {}) }, { status: 429 });
    }
    console.error("[stats] query failed", section, error);
    // Only the allowlisted owner reaches this point, so the real reason is safe to show.
    const reason = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: `Could not load this section. ${reason}` }, { status: 502 });
  }
}
