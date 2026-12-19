import "server-only";

import { formatPercent } from "@/app/stats/stats-format";
import { bucketFor, bucketKey, bucketsBetween, type StatsInterval } from "@/lib/stats-periods";
import type { ProductListTab, SearchListsData, SearchOverviewData, SearchTotals } from "@/lib/stats-types";
import { countryName } from "./country-codes";
import { searchAnalytics, type SearchRequest, type SearchRow } from "./search-console";

// The Google Search view of stats.omentir.com: clicks, impressions, CTR and
// position from Search Console.
//
// Google has hourly rows for about the last 10 days only. A period that starts
// inside that window is cut to the same India-time range the other views use.
// An older period exists only as whole Google days (Pacific time), so there
// each date on the page shows Google's day of the same date.
//
// Google's hours start on the Pacific hour, which is half past the hour in
// India, so an India-time hour or day edge can be off by up to 30 minutes.

type Range = { from: Date; to: Date };
type Counts = Pick<SearchRow, "clicks" | "impressions" | "position">;

const DAY = 86_400_000;
// Measured 2026-12-19: hourly rows reach back 10 Pacific days and Google leaves
// older hours out without an error, so stay well inside that.
const HOURLY_DAYS = 8;
const LIST_ROWS = 100;
const OLD_HOURS = `Hourly numbers from Google go back about ${HOURLY_DAYS} days. For older dates, switch to Today, Yesterday or a longer period.`;

const pacificDate = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" });
const indiaMidnight = (date: string) => Date.parse(`${date}T00:00:00+05:30`);
const startsAtIndiaMidnight = (ms: number) => indiaMidnight(bucketKey(ms, "day")) === ms;
const shiftDate = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);

/**
 * Totals the way Google totals them: position is averaged by impressions, so a
 * result shown once cannot outweigh one shown a thousand times.
 */
export function sumSearchRows(rows: Counts[]): SearchTotals {
  let clicks = 0;
  let impressions = 0;
  let weighted = 0;
  for (const row of rows) {
    clicks += row.clicks;
    impressions += row.impressions;
    weighted += row.position * row.impressions;
  }
  return { clicks, impressions, position: impressions ? weighted / impressions : 0 };
}

function grouped<T extends Counts>(rows: T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group) group.push(row);
    else groups.set(key(row), [row]);
  }
  return [...groups].map(([name, group]) => ({ key: name, ...sumSearchRows(group) }));
}

const toSeries = <T extends Counts>(rows: T[], bucket: (row: T) => string) =>
  grouped(rows, bucket)
    .map(({ key, ...totals }) => ({ bucket: key, ...totals }))
    .sort((a, b) => (a.bucket < b.bucket ? -1 : 1));

const hourRequest = (from: number, to: number, dimensions: string[]): SearchRequest => ({
  startDate: pacificDate.format(from),
  endDate: pacificDate.format(to),
  dimensions,
  hourly: true,
});

/** Google's days for a period that starts at India midnight, with the same number of days before it. */
async function googleDays(range: Range) {
  const dates = bucketsBetween(range.from, range.to, "day");
  const last = dates[dates.length - 1];
  const answer = await searchAnalytics({ startDate: shiftDate(dates[0], -dates.length), endDate: last, dimensions: ["date"] });
  const byDate = new Map(answer.rows.map((row) => [row.keys[0], row]));
  const rows = (list: string[]) => list.flatMap((date) => byDate.get(date) ?? []);
  const open = answer.firstIncompleteDate;
  const finished = dates.filter((date) => !open || date < open);
  return {
    current: dates.flatMap((date) => {
      const row = byDate.get(date);
      return row ? [{ ...row, date }] : [];
    }),
    // Only finished days, against the same days of the previous period.
    compare: finished.length
      ? { current: sumSearchRows(rows(finished)), previous: sumSearchRows(rows(finished.map((date) => shiftDate(date, -dates.length)))) }
      : null,
    countingFrom: open && open <= last ? open : null,
  };
}

export async function loadSearchOverview(range: Range, interval: StatsInterval, nowMs = Date.now()): Promise<SearchOverviewData> {
  const from = range.from.getTime();
  const to = range.to.getTime();
  const span = to - from;
  const hasHourly = (ms: number) => ms >= nowMs - HOURLY_DAYS * DAY;

  if (!hasHourly(from)) {
    // A rolling window (Last 24 hours, stepped far back) would have to show two whole Google days.
    if (!startsAtIndiaMidnight(from)) throw new Error(OLD_HOURS);
    const days = await googleDays(range);
    return {
      totals: sumSearchRows(days.current),
      compare: days.compare,
      series: toSeries(days.current, (row) => bucketFor(indiaMidnight(row.date), interval)),
      countingFrom: days.countingFrom,
      days: "google",
    };
  }

  const previousToo = hasHourly(from - span);
  const answer = await searchAnalytics(hourRequest(previousToo ? from - span : from, to, ["hour"]));
  const rows = answer.rows.map((row) => ({ ...row, at: Date.parse(row.keys[0]) }));
  const within = (start: number, end: number) => rows.filter((row) => row.at >= start && row.at < end);
  const open = answer.firstIncompleteHour ? Date.parse(answer.firstIncompleteHour) : to;
  // Hours Google is still counting would make every live period look like a drop,
  // so the change covers the finished hours and the same stretch one period back.
  const edge = Math.min(to, open);
  const current = within(from, to);
  let compare: SearchOverviewData["compare"] = null;
  if (previousToo) {
    if (edge > from) compare = { current: sumSearchRows(within(from, edge)), previous: sumSearchRows(within(from - span, edge - span)) };
  } else if (startsAtIndiaMidnight(from)) {
    // The previous period is older than the hourly rows: compare whole Google days.
    compare = (await googleDays(range)).compare;
  }
  return {
    totals: sumSearchRows(current),
    compare,
    series: toSeries(current, (row) => bucketFor(row.at, interval)),
    countingFrom: open < to ? bucketKey(open, "minute") : null,
    days: "india",
  };
}

const position = (n: number) => n.toFixed(1);
const pageLabel = (url: string) => url.replace(/^https?:\/\/(www\.)?omentir\.com(?=\/|$)/, "").replace(/^https?:\/\//, "") || "/";
const deviceLabel = (device: string) => device.charAt(0) + device.slice(1).toLowerCase();

function tabs(label: string, rows: ({ key: string } & SearchTotals)[], name: (key: string) => string): ProductListTab[] {
  const tab = (tabLabel: string, unit: string, metric: "clicks" | "impressions"): ProductListTab => ({
    label: tabLabel,
    unit,
    rows: rows
      .filter((row) => row[metric] > 0)
      .sort((a, b) => b[metric] - a[metric] || b.impressions - a.impressions || (a.key < b.key ? -1 : 1))
      .slice(0, LIST_ROWS)
      .map((row) => ({
        key: row.key,
        label: name(row.key),
        value: row[metric],
        tip: [
          ["Clicks", row.clicks],
          ["Impressions", row.impressions],
          ["CTR", formatPercent(row.impressions ? row.clicks / row.impressions : 0)],
          ["Position", position(row.position)],
        ],
      })),
  });
  return [tab(label, "Clicks", "clicks"), tab("By impressions", "Impressions", "impressions")];
}

export async function loadSearchLists(range: Range, nowMs = Date.now()): Promise<SearchListsData> {
  const from = range.from.getTime();
  const to = range.to.getTime();
  const hourly = from >= nowMs - HOURLY_DAYS * DAY;
  if (!hourly && !startsAtIndiaMidnight(from)) throw new Error(OLD_HOURS);
  const dates = bucketsBetween(range.from, range.to, "day");

  const load = async (dimension: string) => {
    if (!hourly) {
      const answer = await searchAnalytics({ startDate: dates[0], endDate: dates[dates.length - 1], dimensions: [dimension] });
      return grouped(answer.rows, (row) => row.keys[0]);
    }
    // One row per hour and value: keep the hours inside the period, then add each value up.
    const answer = await searchAnalytics(hourRequest(from, to, ["hour", dimension]));
    const inside = answer.rows.filter((row) => {
      const at = Date.parse(row.keys[0]);
      return at >= from && at < to;
    });
    return grouped(inside, (row) => row.keys[1]);
  };

  const [queries, pages, countries, devices] = await Promise.all(["query", "page", "country", "device"].map(load));
  return {
    queries: tabs("Queries", queries, (query) => query),
    pages: tabs("Pages", pages, pageLabel),
    countries: tabs("Countries", countries, countryName),
    devices: tabs("Devices", devices, deviceLabel),
  };
}
