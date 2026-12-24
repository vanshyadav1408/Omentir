import "server-only";

import {
  BACKFEED_PAUSE_CONFIDENCE,
  BACKFEED_STATE_COLLECTION,
  plainRate,
  probabilityHigher,
  type BackfeedState,
  type MessagePreference,
} from "./backfeed";
import { reserveBackfeedReads } from "./backfeed-budget";
import { getDb } from "./firebase";
import {
  MESSAGE_DAYS,
  OUTREACH_COLLECTION,
  outreachCampaignKeys,
  outreachEnrollmentKey,
  outreachSenderKey,
  outreachTimeline,
  type OutreachEvent,
} from "./outreach-events";
import { abVariantFor, stepHasVariant } from "./outreach-rules";
import { FOLLOW_UP_HOURS } from "./send-schedule";
import type { Campaign, CampaignEnrollment } from "./types";

const DAY = 86_400_000;
const HISTORY_DAYS = 90;
const MAX_EVENTS = 20_000;
const MIN_SENDS = 20;
const MIN_POSITIVE = 5;

// Never pool a follow-up with an opener, different senders, or different
// versions of the owner's copy. revisionKey includes workspace and campaign.
function groupKey(e: Pick<OutreachEvent, "revisionKey" | "toneKey" | "goal" | "window" | "senderKey" | "step" | "source" | "variant">) {
  return JSON.stringify([e.revisionKey, e.toneKey, e.goal, e.window, e.senderKey, e.step, e.source, e.variant]);
}

// The enrollment key is already a workspace-scoped hash. Keep a stable half
// on the original writer and schedule independently of invite ranking and A/B.
function treated(key: string) {
  return parseInt(key[0], 16) >= 8;
}

type Send = {
  event: OutreachEvent;
  positive: boolean;
  negative: boolean;
  booked: boolean;
  unknown: boolean;
};

function outcomes(rows: Send[]) {
  const rate = (matches: (row: Send) => boolean) => plainRate(rows.filter(matches).length, rows.length);
  return {
    positive: rate((r) => r.positive),
    possible: rate((r) => r.positive || r.unknown),
    negative: rate((r) => r.negative),
    booked: rate((r) => r.booked),
  };
}

// Count even unclassified responses in the alternative's favor. A refusal
// must never win just because it was a reply.
function winner(rows: Send[], matches: (event: OutreachEvent) => boolean) {
  const a = rows.filter((row) => matches(row.event));
  const b = rows.filter((row) => !matches(row.event));
  if (Math.min(a.length, b.length) < MIN_SENDS) return;
  const first = outcomes(a);
  const second = outcomes(b);
  const beats = (x: typeof first, y: typeof first) =>
    x.positive.hits >= MIN_POSITIVE && probabilityHigher(x.positive, y.possible) >= 0.99 &&
    x.negative.hits / x.negative.n <= y.negative.hits / y.negative.n &&
    probabilityHigher(y.booked, x.booked) < 0.95;
  if (beats(first, second)) return true;
  if (beats(second, first)) return false;
}

function worse(rows: Send[], since: string) {
  const recent = rows.filter(({ event }) => event.at >= since);
  const a = recent.filter(({ event }) => treated(event.enrollmentKey!));
  const b = recent.filter(({ event }) => !treated(event.enrollmentKey!));
  if (Math.min(a.length, b.length) < MIN_SENDS) return false;
  const changed = outcomes(a);
  const original = outcomes(b);
  return probabilityHigher(original.positive, changed.possible) >= BACKFEED_PAUSE_CONFIDENCE ||
    probabilityHigher(original.booked, changed.booked) >= BACKFEED_PAUSE_CONFIDENCE ||
    probabilityHigher(changed.negative, original.negative) >= BACKFEED_PAUSE_CONFIDENCE;
}

export function learnMessagePreferences(
  workspaceId: string,
  events: OutreachEvent[],
  now: number,
  previous: MessagePreference[] = [],
) {
  const live = events.filter((e) => e.workspaceId === workspaceId && !e.historical &&
    Date.parse(e.at) >= now - HISTORY_DAYS * DAY && Date.parse(e.at) <= now);
  const { matching, labelFor } = outreachTimeline(live);
  const groups = new Map<string, Send[]>();
  const seen = new Set<string>();
  for (const event of live) {
    if (event.kind !== "outbound" || event.runNow || event.ambiguousCampaign ||
        (event.source !== "sequence_ai" && event.source !== "sequence_template") ||
        !event.senderKey || !event.revisionKey || !event.enrollmentKey || !event.messageKey ||
        event.step == null || event.priorReplies !== 0 || event.priorSends == null ||
        Date.parse(event.at) + MESSAGE_DAYS * DAY > now) continue;
    const key = groupKey(event);
    // Retries and duplicate events cannot multiply one lead's evidence.
    const id = key + event.leadKey;
    if (seen.has(id)) continue;
    seen.add(id);
    const labels = matching(event, MESSAGE_DAYS).map(labelFor);
    const negative = labels.some((label) => label?.replyIntent === "negative");
    const booked = labels.some((label) => label?.inferredBooking);
    const rows = groups.get(key) ?? [];
    rows.push({
      event, booked, negative,
      positive: !negative && (booked || labels.some((label) => label?.interested)),
      unknown: labels.some((label) => !label?.replyIntent),
    });
    groups.set(key, rows);
  }

  const old = new Map(previous.map((preference) => [preference.key, preference]));
  const preferences: MessagePreference[] = [];
  for (const [key, rows] of groups) {
    const prior = old.get(key);
    const since = prior?.since ?? new Date(now).toISOString();
    if (prior?.stopped || (prior && worse(rows, since))) {
      preferences.push({ key, since, stopped: true });
      continue;
    }
    if (rows.length < 2 * MIN_SENDS) continue;
    const preference: MessagePreference = { key, since };
    if (rows[0].event.source === "sequence_ai") {
      const short = winner(rows.filter((r) => r.event.words), (e) => e.words! <= 25);
      if (short !== undefined) preference.short = short;
      // The opener already requires one question.
      const question = winner(rows.filter((r) => r.event.priorSends! > 0 && r.event.questions != null),
        (e) => e.questions! > 0);
      if (question !== undefined) preference.question = question;
    }
    const timed = rows.filter((r) => r.event.priorSends! > 0 && r.event.localHour != null);
    const hour = FOLLOW_UP_HOURS.find((start) => winner(timed, (e) => e.localHour! >= start && e.localHour! < start + 3));
    if (hour !== undefined) preference.hour = hour;
    if (preference.short !== undefined || preference.question !== undefined || preference.hour !== undefined) {
      preferences.push(preference);
    }
  }
  return preferences;
}

// Run once under the same daily claim as invite ranking. A failed, partial
// or unaffordable scan disables suggestions without blocking invite ranking.
export async function loadMessagePreferences(workspaceId: string, now: number, previous?: MessagePreference[]) {
  const db = getDb();
  const from = new Date(now - HISTORY_DAYS * DAY).toISOString();
  const query = db.collection(OUTREACH_COLLECTION)
    .where("workspaceId", "==", workspaceId)
    .where("kind", "in", ["outbound", "inbound", "classified"])
    .where("at", ">=", from).where("at", "<=", new Date(now).toISOString());
  const count = (await query.limit(MAX_EVENTS + 1).count().get()).data().count;
  if (count > MAX_EVENTS) throw new Error("More than 20,000 message events in 90 days.");
  if (count < MIN_SENDS * 2) return [];
  if (!(await reserveBackfeedReads("ranking", count + 1))) throw new Error("Daily Backfeed read limit reached.");
  const gaps = await db.collection("automationLocks")
    .where("backfeedGapMonth", ">=", from.slice(0, 7)).limit(1).get();
  if (gaps.size) throw new Error("The monthly event limit left a gap in message history.");
  const snap = await query.select(
    "workspaceId", "at", "historical", "kind", "senderKey", "leadKey", "enrollmentKey", "messageKey",
    "previousOutboundKey", "source", "step", "variant", "revisionKey", "goal", "toneKey", "window",
    "runNow", "ambiguousCampaign", "priorReplies", "priorSends", "localHour", "words", "questions",
    "characters", "attachments", "replyIntent", "interested", "inferredBooking",
  ).limit(count + 1).get();
  if (snap.size > count) throw new Error("New events arrived while reading message history.");
  return learnMessagePreferences(workspaceId, snap.docs.map((doc) => doc.data() as OutreachEvent), now, previous);
}

export async function messagePreferenceForStep(
  enabled: boolean | undefined,
  campaign: Campaign,
  enrollment: Pick<CampaignEnrollment, "id" | "messageEdits">,
  stepIndex: number,
  senderId: string,
) {
  const step = campaign.steps[stepIndex];
  if (enabled !== true || step?.type !== "message" || enrollment.messageEdits?.[step.id]?.trim()) return;
  const { workspaceId } = campaign;
  if (!treated(outreachEnrollmentKey(workspaceId, enrollment.id))) return;
  try {
    const state = (await getDb().collection(BACKFEED_STATE_COLLECTION).doc(workspaceId).get()).data() as BackfeedState | undefined;
    if (state?.workspaceId !== workspaceId || (state.mode !== "watching" && state.mode !== "acting") ||
        state.lastError || state.messageError || !(Date.parse(state.lastRunAt ?? "") >= Date.now() - 36 * 3_600_000)) return;
    const key = groupKey({
      ...outreachCampaignKeys(workspaceId, campaign),
      step: stepIndex, senderKey: outreachSenderKey(workspaceId, senderId),
      source: step.messageTemplate.trim() ? "sequence_template" : "sequence_ai",
      variant: stepHasVariant(step) ? abVariantFor(enrollment.id) : null,
    });
    return state.messagePreferences?.find((p) => p.key === key && !p.stopped);
  } catch (error) {
    console.warn("[backfeed] Could not load message preferences:", error);
    return undefined;
  }
}
