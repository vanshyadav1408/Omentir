"use client";

import { useMemo, useState } from "react";
import { bucketsBetween, isStatsInterval, type StatsInterval } from "@/lib/stats-periods";
import type { SearchOverviewData, SearchTablesData, SearchTotals, StatsResponse } from "@/lib/stats-types";
import { SearchTableCard } from "./search-table-card";
import { changeRatio, formatNumber, formatPercent, tooltipLabel } from "./stats-format";
import { StatsLineChart } from "./stats-line-chart";

// The Google Search view of stats.omentir.com: what Search Console reports for
// omentir.com. Same cards and chart as the other views, fed by
// /api/stats?section=search*.

type Section<T> = { data?: T; loading: boolean; error?: string };

type Props = {
  /** The whole answer: the chart follows the answer's own period, which can be up to 30 minutes old. */
  overview: Section<StatsResponse<SearchOverviewData>>;
  tables: Section<SearchTablesData>;
};

type ChartKey = "clicks" | "impressions" | "ctr" | "position";

const ctr = (t: SearchTotals) => (t.impressions ? t.clicks / t.impressions : 0);
const place = (n: number) => (n ? n.toFixed(1) : "-");

const METRICS: {
  key: ChartKey;
  label: string;
  color: string;
  /** Going up is bad. */
  invert?: boolean;
  value: (t: SearchTotals) => number;
  /** KPI text. */
  show: (n: number) => string;
  /** Chart values are plotted as-is, so rates are in percent there. */
  chart?: (t: SearchTotals) => number;
  format?: (n: number) => string;
}[] = [
  { key: "clicks", label: "Clicks", color: "var(--st-visitors)", value: (t) => t.clicks, show: formatNumber },
  { key: "impressions", label: "Impressions", color: "#c6a4ff", value: (t) => t.impressions, show: formatNumber },
  {
    key: "ctr",
    label: "CTR",
    color: "#86d0a0",
    value: ctr,
    show: formatPercent,
    chart: (t) => ctr(t) * 100,
    format: (n) => formatPercent(n / 100),
  },
  { key: "position", label: "Position", color: "#f3c56c", invert: true, value: (t) => t.position, show: place, format: place },
];

export function SearchView({ overview, tables }: Props) {
  const state = { loading: tables.loading, error: tables.error };
  return (
    <>
      <SearchMainCard overview={overview} />
      {/* Queries and pages have long names, so they get the full width and more rows. */}
      <SearchTableCard wide title="Queries" column="Query" noun={["query", "queries"]} table={tables.data?.queries} visible={15} {...state} />
      <SearchTableCard wide title="Pages" column="Page" noun={["page", "pages"]} table={tables.data?.pages} visible={15} {...state} />
      <div className="stats-grid">
        <SearchTableCard title="Countries" column="Country" noun={["country", "countries"]} table={tables.data?.countries} visible={10} {...state} />
        <SearchTableCard title="Devices" column="Device" noun={["device", "devices"]} table={tables.data?.devices} visible={10} {...state} />
      </div>
    </>
  );
}

function SearchMainCard({ overview }: Pick<Props, "overview">) {
  const [metric, setMetric] = useState<ChartKey>("clicks");
  const selected = METRICS.find((m) => m.key === metric)!;
  const response = overview.data;
  const data = response?.data;
  const answered = response?.interval;
  const interval: StatsInterval = isStatsInterval(answered) ? answered : "day";

  const buckets = useMemo(() => {
    if (!response) return [];
    const all = bucketsBetween(new Date(response.range.from), new Date(response.range.to), interval);
    // Google runs hours behind, so the line stops at its latest number instead of dropping to zero.
    const end = all.lastIndexOf(response.data.series.at(-1)?.bucket ?? "");
    return end >= 0 ? all.slice(0, end + 1) : all;
  }, [response, interval]);

  const values = useMemo(() => {
    const byBucket = new Map((data?.series ?? []).map((row) => [row.bucket, row]));
    const plot = selected.chart ?? selected.value;
    return buckets.map((bucket) => {
      const row = byBucket.get(bucket);
      return row ? plot(row) : 0;
    });
  }, [data, buckets, selected]);

  const note = data
    ? [
        data.days === "google" ? "Days here are Google's days, on Pacific time." : "",
        data.countingFrom
          ? `Google is still counting from ${tooltipLabel(data.countingFrom, data.days === "india" ? "minute" : "day")}.`
          : "",
        data.countingFrom && data.compare ? "The percentages leave that part out." : "",
      ]
        .filter(Boolean)
        .join(" ")
    : "";

  return (
    <section className={`stats-card${overview.loading ? " is-loading" : ""}`} aria-label="Google Search overview">
      <div className="stats-card-body">
        <div className="stats-kpis">
          {METRICS.map((m) => {
            const change = data?.compare ? changeRatio(m.value(data.compare.current), m.value(data.compare.previous)) : null;
            const good = change == null || change === 0 ? null : (change > 0) !== !!m.invert;
            return (
              <button
                key={m.key}
                type="button"
                className={`stats-kpi is-toggle${metric === m.key ? "" : " is-off"}`}
                aria-pressed={metric === m.key}
                title={`Show ${m.label === "CTR" ? m.label : m.label.toLowerCase()} on the chart`}
                onClick={() => setMetric(m.key)}
              >
                <div className="stats-kpi-label">
                  <span className="stats-kpi-check" style={{ color: m.color }} aria-hidden />
                  {m.label}
                </div>
                <div className="stats-kpi-value">{data ? m.show(m.value(data.totals)) : "·"}</div>
                <div className={`stats-kpi-change${good == null ? "" : good ? " is-good" : " is-bad"}`}>
                  {change == null ? "" : `${Math.round(Math.abs(change) * 100)}% ${change >= 0 ? "↑" : "↓"}`}
                </div>
              </button>
            );
          })}
        </div>

        <div className="stats-chart">
          {overview.error ? (
            <div className="stats-empty stats-error" style={{ minHeight: 300 }}>{overview.error}</div>
          ) : data && data.series.length === 0 ? (
            <div className="stats-empty" style={{ minHeight: 300 }}>Google has no numbers for this period.</div>
          ) : data ? (
            <StatsLineChart
              buckets={buckets}
              interval={interval}
              height={300}
              format={selected.format}
              series={[{ key: metric, label: selected.label, color: selected.color, values }]}
            />
          ) : (
            <div className="stats-empty" style={{ minHeight: 300 }} />
          )}
        </div>
        {note && !overview.error && <p className="stats-note">{note}</p>}
      </div>
    </section>
  );
}
