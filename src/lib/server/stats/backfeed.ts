import "server-only";

import { BACKFEED_STATE_COLLECTION, type BackfeedState } from "../backfeed";
import { DAILY_READS, reserveBackfeedReads } from "../backfeed-budget";
import { getDb } from "../firebase";
import { OUTREACH_COLLECTION, type OutreachEvent } from "../outreach-events";
import type { BackfeedData, BackfeedLearnerRow, BackfeedRow } from "@/lib/stats-types";

type Range = { from: Date; to: Date };
const DAY = 86_400_000;
const ACCEPT_DAYS = 21;
const MESSAGE_DAYS = 7;
const unknown = "Unknown";
const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function dimensions(event: OutreachEvent, mode?: OutreachEvent["mode"]) {
  const band = (n?: number | null) => n == null ? unknown : n >= 90 ? "90+" : n >= 70 ? "70 to 89" : "Under 70";
  const bool = (value?: boolean | null) => value == null ? unknown : value ? "Yes" : "No";
  const groups: Record<string, string> = {
    Country: event.country ?? unknown,
    Job: event.role ?? unknown,
    Seniority: event.seniority ?? unknown,
    Source: event.signal ?? mode ?? unknown,
    Fit: band(event.fit),
    Intent: band(event.intentScore),
    "Signal strength": band(event.strength),
    "Buying authority": band(event.authority),
    "Recent activity": event.activity ?? unknown,
    "Sender rotation": bool(event.rotating),
    "Writing rules": bool(event.customRules),
    "Local hour": event.localHour == null ? unknown : String(event.localHour).padStart(2, "0") + ":00",
    "Local weekday": event.localDay == null ? unknown : days[event.localDay],
    "Send window": event.window ?? unknown,
    "Campaign goal": event.goal ?? unknown,
    "Reply handling": event.handling ?? unknown,
    "Manual run": bool(event.runNow),
    "Lead age": event.leadAgeSec == null ? unknown : event.leadAgeSec < 3600 ? "Under 1 hour"
      : event.leadAgeSec < 86400 ? "1 to 24 hours" : event.leadAgeSec < 604800 ? "1 to 7 days" : "7+ days",
    "Word count": event.words == null ? unknown : !event.words ? "0" : event.words <= 25 ? "1 to 25"
      : event.words <= 50 ? "26 to 50" : event.words <= 100 ? "51 to 100" : "101+",
    Questions: String(event.questions ?? unknown),
    "Includes link": bool(event.links == null ? null : event.links > 0),
    "Mentions meeting": bool(event.mentionsMeeting),
    "Mentions price": bool(event.mentionsPrice),
    "First name": bool(event.mentionsFirstName),
    "Company name": bool(event.mentionsCompany),
    "Data source": event.historical ? "Reconstructed" : "Live",
  };
  if (event.kind === "invite") {
    groups["Invite note"] = event.noteMode ?? unknown;
    groups["Note dropped"] = bool(event.noteDropped);
  } else {
    groups["Message source"] = event.source ?? unknown;
    if (event.source === "sequence_ai") groups["Used saved draft"] = bool(event.reusedDraft);
    if (event.secondsAfterOutbound != null) {
      const hours = event.secondsAfterOutbound / 3600;
      groups["Time since last send"] = hours < 1 ? "Under 1 hour" : hours < 24 ? "1 to 24 hours"
        : hours < 72 ? "1 to 3 days" : hours < 168 ? "3 to 7 days" : "7+ days";
    }
    groups["Message number"] = event.priorSends == null ? unknown : String(event.priorSends + 1);
    groups["Previous replies"] = event.priorReplies == null ? unknown : event.priorReplies ? "Ongoing conversation" : "No reply yet";
    if (event.variant && event.revisionKey) {
      groups["A/B by campaign revision and step"] = [event.revisionKey.slice(0, 12), (event.step ?? 0) + 1, event.variant].join(" / ");
    }
  }
  return groups;
}

function within(start: OutreachEvent, next: OutreachEvent, days: number) {
  const delay = Date.parse(next.at) - Date.parse(start.at);
  return delay >= 0 && delay <= days * DAY;
}

function sameSender(a: OutreachEvent, b: OutreachEvent) {
  return !a.senderKey || !b.senderKey || a.senderKey === b.senderKey;
}

function tally(values: string[]) {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) || 0) + 1);
  return [...counts].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count);
}

// Count exposures once, even when a lead splits one answer across several
// messages. Windows belong to the starting event, including for past periods.
export function summarizeOutreach(events: OutreachEvent[], range: Range, now: number): BackfeedData {
  const from = range.from.toISOString();
  const to = range.to.toISOString();
  const period = events.filter((e) => e.at >= from && e.at < to);
  const ofKind = (kind: OutreachEvent["kind"]) => period.filter((e) => e.kind === kind);
  const uniqueLeads = (items: OutreachEvent[]) => new Set(items.map((e) => e.leadKey)).size;
  const labels = new Map<string, OutreachEvent>();
  const timeline = new Map<string, OutreachEvent[]>();
  const modes = new Map<string, OutreachEvent["mode"]>();
  for (const event of events) {
    if (event.kind === "classified" && event.messageKey) {
      labels.set(event.messageKey, event);
      continue;
    }
    if (event.mode && event.sourceAgentKey) modes.set(event.sourceAgentKey, event.mode);
    const lead = timeline.get(event.leadKey) ?? [];
    lead.push(event);
    timeline.set(event.leadKey, lead);
  }
  const replies = new Map<string, OutreachEvent[]>();
  for (const lead of timeline.values()) {
    lead.sort((a, b) => a.at.localeCompare(b.at));
    let lastSend: OutreachEvent | undefined;
    for (const event of lead) {
      if (event.kind === "outbound") lastSend = event;
      if (event.kind !== "inbound") continue;
      // Native LinkedIn and file-only sends have no entry in the text transcript.
      const outsideTranscript = lastSend?.source === "linkedin" || (lastSend?.attachments && !lastSend.characters);
      const target = lastSend && outsideTranscript && sameSender(lastSend, event)
        ? lastSend.messageKey : event.previousOutboundKey;
      if (!target) continue;
      const group = replies.get(target) ?? [];
      group.push(event);
      replies.set(target, group);
    }
  }

  const mature = (e: OutreachEvent, days: number) => Date.parse(e.at) + days * DAY <= now;
  const following = (e: OutreachEvent, days: number) =>
    (timeline.get(e.leadKey) ?? []).filter((next) => within(e, next, days));
  const matching = (e: OutreachEvent, days: number) =>
    (replies.get(e.messageKey || "") ?? []).filter((r) => sameSender(e, r) && within(e, r, days));
  const labelFor = (e: OutreachEvent) => labels.get(e.messageKey || "");
  const accepted = (e: OutreachEvent) => following(e, ACCEPT_DAYS).find((n) =>
    n.kind === "accepted" && e.enrollmentKey && n.enrollmentKey === e.enrollmentKey);
  const stage = (label: string, items: OutreachEvent[], days: number, outcome: (e: OutreachEvent) => OutreachEvent | undefined) => {
    const eligible = items.filter((e) => mature(e, days));
    const delays: number[] = [];
    for (const e of eligible) {
      const hit = outcome(e);
      if (hit) delays.push((Date.parse(hit.at) - Date.parse(e.at)) / 3600000);
    }
    delays.sort((a, b) => a - b);
    const mid = Math.floor(delays.length / 2);
    const medianHours = delays.length ? (delays[mid] + delays[Math.floor((delays.length - 1) / 2)]) / 2 : null;
    return { label, days, total: items.length, eligible: eligible.length, converted: delays.length, medianHours };
  };
  const outbound = ofKind("outbound");
  const inbound = ofKind("inbound");
  const invites = ofKind("invite");
  // Enrollment stores invite time, but has no durable acceptance timestamp.
  // Treating old invites as unanswered would depress every acceptance rate.
  const timedInvites = invites.filter((e) => !e.historical);
  const enrollments = ofKind("enrolled");
  const acceptances = ofKind("accepted");
  const firstMessage = (e: OutreachEvent) => following(e, MESSAGE_DAYS).find((n) =>
    n.kind === "outbound" && sameSender(e, n) &&
    (n.enrollmentKey ? n.enrollmentKey === e.enrollmentKey : !n.campaignKey || n.campaignKey === e.campaignKey));
  const waiting = acceptances.filter((e) => mature(e, MESSAGE_DAYS) && !firstMessage(e));
  function enrolledOutcome(e: OutreachEvent, metric: "interested" | "inferredBooking") {
    if (!e.enrollmentKey) return;
    const sequence = following(e, ACCEPT_DAYS).filter((n) => n.enrollmentKey === e.enrollmentKey && sameSender(e, n));
    const contact = sequence.find((n) => n.kind === "invite" || n.kind === "outbound");
    if (contact) return sequence.find((n) => n.kind === "inbound" && n.at >= contact.at && labelFor(n)?.[metric]);
  }
  const stages = [
    stage("Found to enrolled", ofKind("discovered").filter((e) => !e.leadsOnly), 7, (e) =>
      following(e, 7).find((n) => n.kind === "enrolled")),
    stage("Enrolled to first outreach", enrollments, 7, (e) =>
      following(e, 7).find((n) => (n.kind === "invite" || n.kind === "outbound") && !!e.enrollmentKey && n.enrollmentKey === e.enrollmentKey)),
    stage("Invite accepted", timedInvites, ACCEPT_DAYS, accepted),
    stage("Accepted to first message", acceptances, MESSAGE_DAYS, firstMessage),
    stage("Message to reply", outbound, MESSAGE_DAYS, (e) => matching(e, MESSAGE_DAYS)[0]),
    stage("Message to strong interest", outbound, MESSAGE_DAYS, (e) => matching(e, MESSAGE_DAYS).find((r) => labelFor(r)?.interested)),
    stage("Message to inferred booking", outbound, MESSAGE_DAYS, (e) => matching(e, MESSAGE_DAYS).find((r) => labelFor(r)?.inferredBooking)),
    stage("Reply to next message", inbound, 1, (e) =>
      following(e, 1).find((n) => n.kind === "outbound" && sameSender(e, n))),
    stage("Enrolled to strong interest", enrollments, ACCEPT_DAYS, (e) => enrolledOutcome(e, "interested")),
    stage("Enrolled to inferred booking", enrollments, ACCEPT_DAYS, (e) => enrolledOutcome(e, "inferredBooking")),
  ];

  const breakdowns = new Map<string, Map<string, BackfeedRow & { owners: Set<string> }>>();
  for (const event of [...timedInvites, ...outbound]) {
    const invite = event.kind === "invite";
    if (!mature(event, invite ? ACCEPT_DAYS : MESSAGE_DAYS)) continue;
    const didAccept = invite && Boolean(accepted(event));
    const responses = invite ? [] : matching(event, MESSAGE_DAYS);
    const classifications = responses.map(labelFor);
    for (const [dimension, label] of Object.entries(dimensions(event, modes.get(event.sourceAgentKey || "")))) {
      const rows = breakdowns.get(dimension) ?? new Map<string, BackfeedRow & { owners: Set<string> }>();
      breakdowns.set(dimension, rows);
      const row = rows.get(label) ?? {
        label, owners: new Set<string>(), workspaces: 0, invites: 0, accepted: 0, sent: 0, replied: 0,
        classified: 0, interested: 0, negative: 0, bookings: 0,
      };
      row.owners.add(event.workspaceId);
      if (invite) {
        row.invites++;
        if (didAccept) row.accepted++;
      } else {
        row.sent++;
        if (responses.length) row.replied++;
        if (classifications.some(Boolean)) row.classified++;
        if (classifications.some((c) => c?.interested)) row.interested++;
        if (classifications.some((c) => c?.replyIntent === "negative")) row.negative++;
        if (classifications.some((c) => c?.inferredBooking)) row.bookings++;
      }
      rows.set(label, row);
    }
  }

  return {
    activity: {
      discovered: ofKind("discovered").length, enrolled: enrollments.length, invites: invites.length,
      accepted: acceptances.length, sent: outbound.length, contacted: uniqueLeads(outbound), replies: inbound.length,
      replied: uniqueLeads(inbound), classified: inbound.filter(labelFor).length,
      interested: uniqueLeads(inbound.filter((e) => labelFor(e)?.interested)),
      inferredBookings: uniqueLeads(inbound.filter((e) => labelFor(e)?.inferredBooking)),
      manualFollowUps: ofKind("follow_up").length,
      reconstructed: period.filter((e) => e.historical).length,
      workspaces: new Set(period.map((e) => e.workspaceId)).size,
    },
    stages,
    breakdowns: [...breakdowns].map(([dimension, rows]) => ({
      dimension,
      rows: [...rows.values()].map(({ owners, ...row }) => ({ ...row, workspaces: owners.size }))
        .sort((a, b) => b.sent + b.invites - a.sent - a.invites),
    })),
    stalled: tally(waiting.map((e) => following(e, MESSAGE_DAYS).findLast((n) =>
      n.kind === "decision" && n.enrollmentKey === e.enrollmentKey)?.result || "No recorded decision")),
    decisions: tally(ofKind("decision").map((e) => e.result || unknown)),
    intents: tally(inbound.map((e) => labelFor(e)?.replyIntent || "Unclassified")),
    sources: tally(outbound.map((e) => e.source || unknown)),
  };
}

const LEARNER_ORDER: BackfeedLearnerRow["mode"][] = ["acting", "paused", "watching", "off"];

// One row per workspace that ever switched Backfeed on, from the record its
// daily run keeps (../backfeed-run.ts). Not tied to the selected period.
async function loadBackfeedLearner(limit: number): Promise<BackfeedLearnerRow[]> {
  if (!limit) return [];
  const db = getDb();
  const states = (await db.collection(BACKFEED_STATE_COLLECTION).limit(limit + 1).get()).docs;
  if (states.length > limit) throw new BackfeedReportLimit("The workspace list changed. Refresh to include new workspaces.");
  if (!states.length) return [];
  const workspaces = await db.getAll(
    ...states.map((doc) => db.collection("workspaces").doc(doc.id)),
    { fieldMask: ["name", "notificationEmail"] },
  );
  const labels = new Map(
    workspaces.map((doc) => {
      const email = String(doc.get("notificationEmail") || "");
      const name = String(doc.get("name") || "");
      return [doc.id, { workspace: email || name || doc.id, sub: email ? name : "" }];
    }),
  );
  return states
    .map((doc): BackfeedLearnerRow => {
      const state = doc.data() as Partial<BackfeedState>;
      const label = labels.get(doc.id);
      return {
        id: doc.id,
        workspace: label?.workspace ?? doc.id,
        ...(label?.sub ? { sub: label.sub } : {}),
        mode: state.mode ?? "watching",
        reason: state.reason ?? "",
        provenDays: state.provenDays ?? 0,
        counted: state.counted ?? 0,
        accepted: state.accepted ?? 0,
        auc: state.auc ?? null,
        aucLow: state.aucLow ?? null,
        aucHigh: state.aucHigh ?? null,
        waiting: state.waiting ?? 0,
        movedLastRun: state.movedLastRun ?? 0,
        movedTotal: state.movedTotal ?? 0,
        treated: state.arms?.treated ?? null,
        control: state.arms?.control ?? null,
        sure: state.arms?.sure ?? null,
        ...(state.lastRunAt ? { lastRunAt: state.lastRunAt } : {}),
        ...(state.lastError ? { lastError: state.lastError } : {}),
      };
    })
    .sort(
      (a, b) =>
        LEARNER_ORDER.indexOf(a.mode) - LEARNER_ORDER.indexOf(b.mode) ||
        b.counted - a.counted ||
        a.workspace.localeCompare(b.workspace),
    );
}

// One report holds its whole cohort in memory. Only load one per process.
const MAX_REPORT_EVENTS = 50_000;
let loadingReport = false;

export class BackfeedReportLimit extends Error {}

export async function loadBackfeedData(range: Range): Promise<BackfeedData> {
  if (loadingReport) throw new BackfeedReportLimit("Another report is loading. Try again in a minute.");
  loadingReport = true;
  try {
    const now = Date.now();
    const db = getDb();
    // Outcomes for a past cohort may fall in a later month.
    const until = new Date(Math.min(now, range.to.getTime() + ACCEPT_DAYS * DAY));
    const cohort = db.collection(OUTREACH_COLLECTION)
      .where("at", ">=", range.from.toISOString()).where("at", "<", until.toISOString())
      .orderBy("at");
    const count = (await cohort.limit(MAX_REPORT_EVENTS + 1).count().get()).data().count;
    if (count > MAX_REPORT_EVENTS) {
      throw new BackfeedReportLimit("This report covers more than 50,000 events. Choose a shorter period.");
    }
    // Even an empty period loads the latest learner records and workspace labels.
    const states = (await db.collection(BACKFEED_STATE_COLLECTION)
      .limit(DAILY_READS.report / 2 + 1).count().get()).data().count;
    const overhead = 10 + Math.ceil(count / 1000) + Math.ceil(states / 1000);
    if (!(await reserveBackfeedReads("report", count + 2 * states + overhead))) {
      throw new BackfeedReportLimit("This report exceeds today's read budget. Try a shorter period or come back after midnight UTC.");
    }
    const gaps = await db.collection("automationLocks")
      .where("backfeedGapMonth", ">=", range.from.toISOString().slice(0, 7))
      .where("backfeedGapMonth", "<=", new Date(until.getTime() - 1).toISOString().slice(0, 7))
      .limit(1).get();
    const events = await readReportEvents(cohort, count);
    const learner = await loadBackfeedLearner(states);
    return {
      ...summarizeOutreach(events, range, now),
      ...(learner.length ? { learner } : {}),
      ...(!gaps.empty ? { collectionLimited: true } : {}),
    };
  } finally {
    loadingReport = false;
  }
}

async function readReportEvents(cohort: FirebaseFirestore.Query, limit: number) {
  if (!limit) return [];
  const fields = [
    "at", "kind", "historical", "workspaceId", "leadKey", "campaignKey", "senderKey", "enrollmentKey",
    "messageKey", "previousOutboundKey", "mode", "leadsOnly", "sourceAgentKey", "country", "role",
    "seniority", "signal", "fit", "intentScore", "strength", "authority", "activity", "leadAgeSec",
    "rotating", "customRules", "localHour", "localDay", "window", "goal", "handling", "runNow",
    "characters", "words", "questions", "links", "mentionsMeeting", "mentionsPrice", "mentionsFirstName",
    "mentionsCompany", "noteMode", "noteDropped", "source", "attachments", "reusedDraft", "secondsAfterOutbound",
    "priorSends", "priorReplies", "variant", "revisionKey", "step", "result", "replyIntent", "interested", "inferredBooking",
  ];
  const events: OutreachEvent[] = [];
  let next = cohort;
  while (events.length < limit) {
    const size = Math.min(1000, limit - events.length);
    const page = await next.select(...fields).limit(size).get();
    for (const doc of page.docs) events.push(doc.data() as OutreachEvent);
    if (page.size < size) return events;
    next = cohort.startAfter(page.docs[page.size - 1]);
  }
  // A late sync may have added events since the count. Never show a partial rate.
  if ((await next.limit(1).count().get()).data().count) {
    throw new BackfeedReportLimit("New events arrived while the report loaded. Refresh to include them.");
  }
  return events;
}
