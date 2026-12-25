// Payloads returned by /api/stats for stats.omentir.com.

import type { BackfeedKindResult, MessageHour, MessageTrial } from "./server/backfeed";

export type StatsFilter = { key: string; value: string; label: string };

export type StatsComparison = { current: number; previous: number };

export type StatsOverviewData = {
  kpis: {
    visitors: StatsComparison;
    revenue: StatsComparison;
    /** People who paid in the period (conversion rate = customers / visitors). */
    customers: StatsComparison;
    bounceRate: StatsComparison;
    sessionSeconds: StatsComparison;
  };
  online: number;
  series: {
    bucket: string;
    visitors: number;
    newRevenue: number;
    renewalRevenue: number;
    customers: number;
  }[];
};

export type StatsBreakdownRow = {
  value: string;
  /** Display hint: the country code for location rows, otherwise the value. */
  label: string;
  visitors: number;
  signups: number;
  paid: number;
  revenue: number;
  clicks?: number;
};

export type StatsBreakdownData = { tabs: StatsBreakdownRow[][] };

export type StatsGoalsData = {
  totals: { event: string; people: number; completions: number }[];
  series: { event: string; bucket: string; people: number }[];
};

export type StatsAiData = {
  pages: { page: string; ai: string; kind: string; fetches: number }[];
  rows: { bucket: string; ai: string; kind: string; fetches: number }[];
};

export type StatsSection = "overview" | "sources" | "pages" | "location" | "tech" | "goals" | "ai" | "product" | "product-app" | "mcp" | "mcp-lists" | "search" | "search-tables" | "backfeed";

// ------------------------------------------------------------------ Product analytics

/** One row of a Product or MCP list card. `tip` lines show on hover; `display` replaces the number. */
export type ProductListRow = { key: string; label: string; sub?: string; value: number; display?: string; tip?: [label: string, value: number | string][] };
/** With a filterKey, clicking a row filters the view to `filterKey = row.key`. */
export type ProductListTab = { label: string; unit: string; rows: ProductListRow[]; filterKey?: string; filterLabel?: string };

export type ProductMetric = "newUsers" | "agentsCreated" | "leadsFound" | "leadsContacted" | "replies" | "meetings";

/** Firestore side: what the product did in the period. */
export type ProductOverviewData = {
  kpis: Record<ProductMetric, StatsComparison>;
  series: ({ bucket: string } & Record<ProductMetric, number>)[];
  users: ProductListTab[];
  agents: ProductListTab[];
  outreach: ProductListTab[];
  customers: ProductListTab[];
  linkedin: ProductListTab[];
};

/** PostHog side: who used the app (pageviews on app paths). */
export type ProductAppData = {
  activeUsers: StatsComparison;
  activeNow: number;
  series: { bucket: string; activeUsers: number }[];
  users: ProductListRow[];
  pages: ProductListRow[];
  events: ProductListRow[];
};

// ------------------------------------------------------------------ MCP analytics

export type McpMetric = "users" | "sessions" | "calls" | "errors" | "medianMs";

/** PostHog $mcp_* events from the Omentir MCP server. */
export type McpOverviewData = {
  kpis: Record<McpMetric, StatsComparison>;
  series: ({ bucket: string } & Record<McpMetric, number>)[];
};

export type McpListsData = {
  tools: ProductListTab[];
  clients: ProductListTab[];
  users: ProductListTab[];
  requests: ProductListTab[];
};

// ------------------------------------------------------------------ Google Search

/** Search Console totals. Position is averaged by impressions; CTR is clicks / impressions. */
export type SearchTotals = { clicks: number; impressions: number; position: number };

export type SearchOverviewData = {
  /** Everything Google has for the period, including hours or days it is still counting. */
  totals: SearchTotals;
  /** The finished part of the period against the same stretch one period back. Null when nothing can be compared. */
  compare: { current: SearchTotals; previous: SearchTotals } | null;
  series: ({ bucket: string } & SearchTotals)[];
  /** Where Google is still counting from: a minute key in India time, or a Google date. Null when the period is final. */
  countingFrom: string | null;
  /** "india": the exact India-time period. "google": whole Google days (Pacific time) with the same dates. */
  days: "india" | "google";
};

export type SearchTableRow = { key: string; label: string } & SearchTotals;

/** Sorted by clicks, then impressions, and cut to the first 1,000. `total` counts every row Google sent. */
export type SearchTable = { rows: SearchTableRow[]; total: number };

export type SearchTablesData = {
  queries: SearchTable;
  pages: SearchTable;
  countries: SearchTable;
  devices: SearchTable;
};

export type StatsResponse<T> = {
  range: { from: string; to: string };
  interval: string;
  /** When PostHog was last queried for this answer. */
  updatedAt: string;
  data: T;
  /** From an earlier 5-minute window; the server is refreshing it in the background. */
  stale?: boolean;
};

/** Stats refresh on 5-minute clock boundaries (server cache window and page timer). */
export const STATS_REFRESH_MS = 5 * 60_000;

export type BackfeedRow = {
  label: string;
  workspaces: number;
  invites: number;
  accepted: number;
  sent: number;
  replied: number;
  classified: number;
  interested: number;
  negative: number;
  bookings: number;
};

type BackfeedSide = { invites: number; accepted: number; interested: number; negative: number };

// What Backfeed's last daily run found and did in each workspace.
export type BackfeedLearnerRow = {
  // The workspace id. Two workspaces of one owner share an email.
  id: string;
  workspace: string;
  // The workspace's name, when the label above is the owner's email.
  sub?: string;
  mode: "off" | "watching" | "acting" | "paused";
  // On, but its daily run is skipped: the reason it gives (backfeed-run.ts).
  idle?: "no_plan" | "outreach_paused" | "first_run";
  messageTrials: MessageTrial[];
  messageHours: MessageHour[];
  messageError?: string;
  reason: string;
  // The invites it learned from, and how many of them were accepted so far.
  counted: number;
  accepted: number;
  kinds: BackfeedKindResult[];
  waiting: number;
  movedLastRun: number;
  movedTotal: number;
  // Invites since it began trading slots that had three weeks to be answered:
  // the leads it ranks and the one in five it leaves alone. sure is how likely
  // the ranked ones accept more.
  treated: BackfeedSide | null;
  control: BackfeedSide | null;
  sure: number | null;
  lastRunAt?: string;
  lastError?: string;
};

export type BackfeedData = {
  collectionLimited?: boolean;
  // Absent when Backfeed never ran in any workspace.
  learner?: BackfeedLearnerRow[];
  // The message trials of all workspaces together. Each workspace still decides
  // from its own.
  messageTrials?: (MessageTrial & { workspaces: number })[];
  activity: {
    discovered: number; enrolled: number; invites: number; accepted: number; sent: number; contacted: number;
    replies: number; replied: number; classified: number; interested: number; inferredBookings: number;
    manualFollowUps: number; reconstructed: number; workspaces: number;
  };
  stages: { label: string; days: number; total: number; eligible: number; converted: number; medianHours: number | null }[];
  breakdowns: { dimension: string; rows: BackfeedRow[] }[];
  stalled: { label: string; count: number }[];
  decisions: { label: string; count: number }[];
  intents: { label: string; count: number }[];
  sources: { label: string; count: number }[];
};
