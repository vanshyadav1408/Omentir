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
  acting: "Moving invites",
  watching: "Watching",
  paused: "Stopped itself",
  off: "Off",
};
const LEARNER_IDLE: Record<NonNullable<BackfeedLearnerRow["idle"]>, string> = {
  no_plan: "Not running: no active plan",
  outreach_paused: "Not running: outreach paused",
  first_run: "Waiting for its first run",
};
const LEARNER_REASON: Record<string, string> = {
  switched_off: "Switched off",
  nothing_to_move: "No waiting lead is clearly better than the next ones",
  ranking: "Better leads go first",
  worse_accepted: "The leads it ranked accepted less",
  worse_interested: "The leads it ranked gave fewer interested replies",
  worse_negative: "The leads it ranked gave more negative replies",
};
const LEAD_KIND: Record<string, string> = {
  comment: "Commented",
  topic: "Commented on a product topic",
  post: "Posted",
  poster: "Searched, posts too",
  reaction: "Reacted",
  news: "In the news",
  search: "Searched",
  csv: "CSV import",
  linkedin_import: "LinkedIn import",
};

// What each kind of lead did so far, the best chance of a conversation first.
function kindSummary({ kinds }: BackfeedLearnerRow) {
  if (!kinds.length) return "N/A";
  return kinds.map(({ kind, country, invites, accepted, talked, chance }) => (
    <div key={`${kind}/${country}`}>
      {LEAD_KIND[kind] ?? kind}{country && ` in ${country}`}: {formatPercent(chance)} chance, {formatNumber(invites)} invites, {formatNumber(accepted)} accepted, {formatNumber(talked)} talked
    </div>
  ));
}

function side(counts: BackfeedLearnerRow["treated"]) {
  if (!counts?.invites) return "N/A";
  return `${ratio(counts.accepted, counts.invites)} of ${formatNumber(counts.invites)}, ${formatNumber(counts.interested)} interested, ${formatNumber(counts.negative)} negative`;
}

type Trial = NonNullable<BackfeedData["messageTrials"]>[number];

function styleLabel({ message, style }: Pick<Trial, "message" | "style">) {
  if (style === "short") return "Shorter";
  return message === 1 ? "Asks how they do it today" : message === 2 ? "No question" : "Ends with a question";
}

// How each workspace's next AI messages are split between the usual brief and
// the new styles, and the follow-up hours it moved to.
function messageSummary(row: BackfeedLearnerRow) {
  if (row.mode === "off") return LEARNER_MODE.off;
  const lines = [
    ...(row.messageError ? [`Last scan failed: ${row.messageError}`] : []),
    ...row.messageTrials.map((trial) => `Message ${trial.message}: ${styleLabel(trial).toLowerCase()} in ${formatPercent(trial.chance)}`),
    ...row.messageHours.map(({ window, hour }) => `Follow-ups at ${hour}:00 (${window})`),
  ];
  return lines.length ? lines.map((line) => <div key={line}>{line}</div>) : "No tried styles yet";
}

function MessageTrialCard({ trials }: { trials: Trial[] }) {
  if (!trials.length) return null;
  const side = (counts: Trial["usual"]) =>
    `${formatNumber(counts.sent)} sent, ${ratio(counts.answered, counts.sent)} answered, ${ratio(counts.refused, counts.sent)} refused`;
  return (
    <section className="stats-card stats-full">
      <div className="stats-card-head">
        <h2>Message styles</h2>
        <span>All workspaces together. Each one still decides from its own results.</span>
      </div>
      <div className="stats-backfeed-table">
        <table className="stats-table">
          <thead>
            <tr><th>Message</th><th>New style</th><th>Workspaces</th><th>Usual</th><th>New style</th><th>Chance the new style is better</th></tr>
          </thead>
          <tbody>
            {trials.map((trial) => (
              <tr key={`${trial.message}/${trial.style}`}>
                <td>{trial.message}</td><td>{styleLabel(trial)}</td><td>{formatNumber(trial.workspaces)}</td>
                <td>{side(trial.usual)}</td><td>{side(trial.changed)}</td><td>{formatPercent(trial.chance)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// Latest daily run for each workspace, independent of the selected period.
function BackfeedLearnerCard({ rows }: { rows: BackfeedLearnerRow[] }) {
  if (!rows.length) return null;
  return (
    <section className="stats-card stats-full">
      <div className="stats-card-head">
        <h2>Backfeed</h2>
        <span>Latest daily run per workspace. Chance is how likely the next invite becomes a conversation.</span>
      </div>
      <div className="stats-backfeed-table stats-backfeed-learner">
        <table className="stats-table">
          <thead>
            <tr>
              <th>Workspace</th><th>Message styles</th><th>Invite order</th><th>Why</th><th>Learned from</th><th>Kinds of leads</th><th>Waiting</th>
              <th>Moved (last run / total)</th><th>Ranked leads accepted</th><th>Other leads accepted</th>
              <th>Chance ranked leads accept more</th><th>Last run</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td>{r.workspace}{r.sub && <span className="stats-row-sub">{r.sub}</span>}</td>
                <td>{messageSummary(r)}</td>
                <td>{r.idle && r.mode !== "off" && r.mode !== "paused" ? LEARNER_IDLE[r.idle] : LEARNER_MODE[r.mode]}</td>
                <td>{r.lastError ? `Last run failed: ${r.lastError}` : LEARNER_REASON[r.reason] ?? "N/A"}</td>
                <td>{r.counted ? `${formatNumber(r.counted)} invites, ${formatPercent(r.accepted / r.counted)} accepted` : "N/A"}</td>
                <td>{kindSummary(r)}</td>
                <td>{formatNumber(r.waiting)}</td>
                <td>{formatNumber(r.movedLastRun)} / {formatNumber(r.movedTotal)}</td>
                <td>{side(r.treated)}</td>
                <td>{side(r.control)}</td>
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
  const learner = (
    <>
      <BackfeedLearnerCard rows={data.learner ?? []} />
      <MessageTrialCard trials={data.messageTrials ?? []} />
    </>
  );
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
