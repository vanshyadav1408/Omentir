"use client";

import { useState } from "react";
import Spinner from "@/app/ui/spinner";
import type { BackfeedData, BackfeedLearnerRow } from "@/lib/stats-types";
import { ProductListCard } from "./product-view";
import { formatDuration, formatNumber, formatPercent } from "./stats-format";

function ratio(n: number, total: number) {
  return total ? `${formatNumber(n)} (${formatPercent(n / total)})` : "N/A";
}

const LEARNER_MODE: Record<BackfeedLearnerRow["mode"], string> = {
  acting: "Trading slots",
  watching: "Watching",
  paused: "Stopped itself",
  off: "Off",
};
const LEARNER_REASON: Record<string, string> = {
  switched_off: "Switched off",
  not_enough_history: "Not enough answered invites yet",
  scores_not_proven: "Scores no better than a coin flip here",
  proven: "Scores beat a coin flip here",
  worse_accepted: "The half it ranked accepted less",
  worse_interested: "The half it ranked got fewer interested replies",
  worse_negative: "The half it ranked got more negative replies",
};

function learnerReason(row: BackfeedLearnerRow) {
  if (row.lastError) return `Last run failed: ${row.lastError}`;
  // It trades from the 14th day in a row that the scores beat a coin flip.
  if (row.reason === "proving") return `Scores beat a coin flip ${row.provenDays} of 14 days running`;
  return LEARNER_REASON[row.reason] ?? "N/A";
}

function half(counts: BackfeedLearnerRow["treated"]) {
  if (!counts?.invites) return "N/A";
  return `${ratio(counts.accepted, counts.invites)} of ${formatNumber(counts.invites)}, ${formatNumber(counts.interested)} interested, ${formatNumber(counts.negative)} negative`;
}

function messageSummary(row: BackfeedLearnerRow) {
  if (row.mode === "off" || row.mode === "paused") return LEARNER_MODE[row.mode];
  if (row.lastError) return "Last run failed";
  if (row.messageError) return row.messageError;
  const counts = row.messagePreferences;
  if (!counts || !(counts.copy || counts.timing || counts.stopped)) return "Watching";
  return `${counts.copy} for copy, ${counts.timing} for timing, ${counts.stopped} stopped`;
}

// Latest daily run for each workspace, independent of the selected period.
function BackfeedLearnerCard({ rows }: { rows: BackfeedLearnerRow[] }) {
  if (!rows.length) return null;
  return (
    <section className="stats-card stats-full">
      <div className="stats-card-head">
        <h2>Backfeed</h2>
        <span>Latest daily run per workspace. Back-test: 50% is a coin flip.</span>
      </div>
      <div className="stats-backfeed-table stats-backfeed-learner">
        <table className="stats-table">
          <thead>
            <tr>
              <th>Workspace</th><th>Message preferences</th><th>Invite order</th><th>Why</th><th>Learned from</th><th>Back-test</th><th>Waiting</th>
              <th>Moved (last run / total)</th><th>Ranked half accepted</th><th>Other half accepted</th>
              <th>Chance ranked half accepts more</th><th>Last run</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td>{r.workspace}{r.sub && <span className="stats-row-sub">{r.sub}</span>}</td>
                <td>{messageSummary(r)}</td>
                <td>{LEARNER_MODE[r.mode]}</td>
                <td>{learnerReason(r)}</td>
                <td>{r.counted ? `${formatNumber(r.counted)} invites, ${formatPercent(r.accepted / r.counted)} accepted` : "N/A"}</td>
                <td>
                  {r.auc == null ? "N/A" : formatPercent(r.auc)}
                  {r.aucLow != null && r.aucHigh != null && ` (${formatPercent(r.aucLow)} to ${formatPercent(r.aucHigh)})`}
                </td>
                <td>{formatNumber(r.waiting)}</td>
                <td>{formatNumber(r.movedLastRun)} / {formatNumber(r.movedTotal)}</td>
                <td>{half(r.treated)}</td>
                <td>{half(r.control)}</td>
                <td>{r.sure == null ? "Too early" : formatPercent(r.sure)}</td>
                <td>{r.lastRunAt ? r.lastRunAt.slice(0, 10) : "N/A"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function BackfeedView({ data, loading, error }: { data?: BackfeedData; loading: boolean; error?: string }) {
  const [dimension, setDimension] = useState("Country");
  if (error) return <div className="stats-empty stats-error">{error}</div>;
  if (!data) return <div className="stats-empty"><Spinner /> Loading outreach</div>;
  const { activity, stages, breakdowns } = data;
  const learner = <BackfeedLearnerCard rows={data.learner ?? []} />;
  const warning = data.collectionLimited && (
    <div className="stats-error" role="status">Backfeed hit its monthly event limit. Some activity may be missing.</div>
  );
  if (!activity.workspaces) {
    return (
      <div className="stats-backfeed" aria-busy={loading}>
        {warning}
        {learner}
        <div className="stats-empty">No outreach events in this period.</div>
      </div>
    );
  }
  const selected = breakdowns.find((b) => b.dimension === dimension) ?? breakdowns[0];
  const metrics = [
    ["Leads found", activity.discovered],
    ["Enrolled", activity.enrolled],
    ["Invites sent", activity.invites],
    ["Accepted", activity.accepted],
    ["Messages sent", activity.sent],
    ["Leads who replied", activity.replied],
    ["Strong interest", activity.interested],
    ["Inferred bookings", activity.inferredBookings],
  ] as const;
  const tab = (label: string, unit: string, items: BackfeedData["decisions"]) => ({
    label, unit, rows: items.map(({ label, count }) => ({ key: label, label: label.replace(/[-_]/g, " "), value: count })),
  });

  return (
    <div className="stats-backfeed" aria-busy={loading}>
      {warning}
      <div className="stats-kpis">
        {metrics.map(([label, count]) => (
          <div key={label} className="stats-kpi">
            <div className="stats-kpi-label">{label}</div>
            <div className="stats-kpi-value">{formatNumber(count)}</div>
          </div>
        ))}
      </div>
      <div className="stats-backfeed-summary">
        <span>{formatNumber(activity.workspaces)} workspaces</span>
        <span>{formatNumber(activity.contacted)} leads messaged</span>
        <span>{formatNumber(activity.classified)} of {formatNumber(activity.replies)} replies classified</span>
        <span>{formatNumber(activity.manualFollowUps)} follow-ups marked done</span>
        {activity.reconstructed > 0 && <span>{formatNumber(activity.reconstructed)} reconstructed events</span>}
      </div>
      {learner}
      <section className="stats-card stats-full">
        <div className="stats-card-head">
          <h2>Outreach outcomes</h2>
          <span>Rates include only completed observation windows.</span>
        </div>
        <div className="stats-backfeed-table">
          <table className="stats-table">
            <thead>
              <tr><th>Stage</th><th>Window</th><th>Started</th><th>Eligible</th><th>Converted</th><th>Median time</th></tr>
            </thead>
            <tbody>
              {stages.map((s) => (
                <tr key={s.label}>
                  <td>{s.label}</td><td>{s.days}d</td>
                  <td>{formatNumber(s.total)}</td><td>{formatNumber(s.eligible)}</td>
                  <td>{ratio(s.converted, s.eligible)}</td>
                  <td>{s.medianHours == null ? "N/A" : formatDuration(s.medianHours * 3600)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <section className="stats-card stats-full">
        <div className="stats-card-head">
          <h2>Compare outreach</h2>
          {selected && (
            <select className="stats-pill" aria-label="Compare by" value={selected.dimension} onChange={(event) => setDimension(event.target.value)}>
              {breakdowns.map((b) => <option key={b.dimension}>{b.dimension}</option>)}
            </select>
          )}
        </div>
        {!selected ? <div className="stats-empty">Choose a period with messages at least 7 days old or invites at least 21 days old.</div> : (
          <div className="stats-backfeed-table">
            <table className="stats-table">
              <thead>
                <tr>
                  <th>{selected.dimension}</th><th>Workspaces</th><th>Invites</th><th>Accepted (21d)</th>
                  <th>Sent</th><th>Replies (7d)</th><th>Classified</th><th>Strong interest (7d)</th><th>Negative (7d)</th><th>Inferred bookings (7d)</th>
                </tr>
              </thead>
              <tbody>
                {selected.rows.map((r) => (
                  <tr key={r.label}>
                    <td>{r.label.replaceAll("_", " ")}</td><td>{formatNumber(r.workspaces)}</td>
                    <td>{formatNumber(r.invites)}</td><td>{ratio(r.accepted, r.invites)}</td>
                    <td>{formatNumber(r.sent)}</td><td>{ratio(r.replied, r.sent)}</td><td>{formatNumber(r.classified)}</td>
                    <td>{ratio(r.interested, r.sent)}</td><td>{ratio(r.negative, r.sent)}</td><td>{ratio(r.bookings, r.sent)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <div className="stats-grid">
        <ProductListCard title="Replies and sends" tabs={[tab("Reply intent", "Replies", data.intents), tab("Message source", "Sends", data.sources)]} loading={loading} />
        <ProductListCard title="Queue decisions" tabs={[tab("Queue decisions", "Events", data.decisions), tab("No message after 7 days", "Accepted", data.stalled)]} loading={loading} />
      </div>
    </div>
  );
}
