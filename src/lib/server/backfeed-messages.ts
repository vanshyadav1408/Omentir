import "server-only";

// Backfeed on AI messages. It tries each style below on some messages, keeps
// the usual brief on the rest, and gives more of the new messages to whichever
// brought better answers in this workspace. The wording of both sides is in
// draftCampaignMessage (./ai.ts). It never touches text the owner wrote, or AI
// text the owner set writing rules for.

import { BACKFEED_STATE_COLLECTION, normalCdf, type BackfeedState, type MessageHour, type MessageTrial } from "./backfeed";
import { reserveBackfeedReads } from "./backfeed-budget";
import {
  MESSAGE_HISTORY_DAYS,
  RESULT_PERIOD_MS,
  rowsOfDeleted,
  type OfCampaign,
  type SavedRows,
  type SavedSend,
} from "./backfeed-results";
import { findNextScheduledStepIndex } from "./campaign-sequence";
import { getDb } from "./firebase";
import {
  MESSAGE_DAYS,
  OUTREACH_COLLECTION,
  outreachEnrollmentKey,
  outreachTimeline,
  sameSender,
  type OutreachEvent,
} from "./outreach-events";
import { activeWritingRules } from "./outreach-rules";
import { FOLLOW_UP_HOURS } from "./send-schedule";
import type { Campaign, CampaignEnrollment, MessageStyles, ReplyIntent } from "./types";

const DAY = 86_400_000;
// It learns from the longest of these that holds at most MAX_EVENTS.
const HISTORY_DAYS = [MESSAGE_HISTORY_DAYS, 90, 45];
const MAX_EVENTS = 20_000;
// A lead who answers warmly often books only after the next message or two.
const OUTCOME_DAYS = 21;
const STYLES = ["short", "question"] as const;
// Neither side ever disappears, so a style that looked bad on a few early
// answers can still recover.
const LEAST_SHARE = 0.1;
// Until results say otherwise the two sides are taken to be equal, give or
// take this much per message. A real first message averages 0.12 (resultOf).
const LIKELY_DIFFERENCE = 0.1;
// How much one message's result varies, and how many messages' worth of weight
// that gets before there are enough real ones to measure it.
const RESULT_VARIANCE = 0.3;
const VARIANCE_WEIGHT = 20;
// Send times are not drawn at random the way styles are, so an hour needs far
// more certainty before it moves anything.
const HOUR_CONFIDENCE = 0.95;
const FRIENDLY = new Set<ReplyIntent>(["hot", "meeting_booked", "warm", "question"]);

// What one message brought: 0 for silence, -1 for a refusal, 1 for another
// answer, 2 for a friendly one. A talk that reached strong interest or a
// booking counts 3 for the message that started it, whoever wrote in between.
function resultOf(answers: (OutreachEvent | undefined)[], talk: (OutreachEvent | undefined)[]) {
  if (!answers.length) return 0;
  if (talk.some((label) => label?.interested || label?.inferredBooking)) return 3;
  const intents = answers.map((label) => label?.replyIntent);
  if (intents.includes("negative")) return -1;
  if (intents.some((intent) => intent && FRIENDLY.has(intent))) return 2;
  return intents.every((intent) => intent === "ooo") ? 0 : 1;
}

type Sample = { within: string; changed: boolean; score: number };

// How much more an average message on the changed side brought, how unsure that
// is, and how likely it is more at all. Sides are compared only inside the same
// group, because the share of a style moves over the months and so do results.
function difference(samples: Sample[]) {
  const groups = new Map<string, { usual: number[]; changed: number[] }>();
  for (const { within, changed, score } of samples) {
    const group = groups.get(within) ?? { usual: [], changed: [] };
    group[changed ? "changed" : "usual"].push(score);
    groups.set(within, group);
  }
  const mean = (scores: number[]) => scores.reduce((sum, score) => sum + score, 0) / scores.length;
  let squares = VARIANCE_WEIGHT * RESULT_VARIANCE;
  let freedom = VARIANCE_WEIGHT;
  let total = 0;
  let weight = 0;
  for (const { usual, changed } of groups.values()) {
    for (const side of [usual, changed]) {
      if (!side.length) continue;
      const average = mean(side);
      squares += side.reduce((sum, score) => sum + (score - average) ** 2, 0);
      freedom += side.length - 1;
    }
    if (!usual.length || !changed.length) continue;
    const size = (usual.length * changed.length) / (usual.length + changed.length);
    total += size * (mean(changed) - mean(usual));
    weight += size;
  }
  const prior = LIKELY_DIFFERENCE ** 2;
  if (!weight) return { gain: 0, spread: LIKELY_DIFFERENCE, sure: 0.5 };
  const variance = squares / freedom / weight;
  const trust = prior / (prior + variance);
  const gain = (total / weight) * trust;
  const spread = Math.sqrt(variance * trust);
  return { gain, spread, sure: normalCdf(gain / spread) };
}

// One trial over several workspaces, for the owner's report: each workspace
// counts by how sure its own result is. It decides nothing.
export function poolTrials(all: MessageTrial[]): (MessageTrial & { workspaces: number })[] {
  const groups = new Map<string, MessageTrial[]>();
  for (const trial of all) {
    const id = `${trial.message}/${trial.style}`;
    groups.set(id, [...(groups.get(id) ?? []), trial]);
  }
  return [...groups.values()].map((trials) => {
    // Every result already leans on the same starting guess. It may count once.
    const guess = LIKELY_DIFFERENCE ** -2;
    const known = trials.reduce((sum, { spread }) => sum + spread ** -2 - guess, guess);
    const gain = trials.reduce((sum, trial) => sum + trial.gain * trial.spread ** -2, 0) / known;
    const spread = known ** -0.5;
    const side = (key: "usual" | "changed") => trials.reduce((sum, trial) => ({
      sent: sum.sent + trial[key].sent,
      answered: sum.answered + trial[key].answered,
      refused: sum.refused + trial[key].refused,
    }), { sent: 0, answered: 0, refused: 0 });
    return {
      ...trials[0], workspaces: trials.length, gain, spread, chance: normalCdf(gain / spread),
      usual: side("usual"), changed: side("changed"),
    };
  });
}

export function learnFromMessages(
  workspaceId: string,
  events: OutreachEvent[],
  now: number,
  // Months in which the event limit was reached.
  gapMonths: string[] = [],
  saved: SavedRows<SavedSend> = new Map(),
): { trials: MessageTrial[]; hours: MessageHour[]; own: OfCampaign<SavedSend>[] } {
  const live = events.filter((event) => event.workspaceId === workspaceId && !event.historical);
  const { following, matching, labelFor } = outreachTimeline(live);
  const seen = new Set<string>();
  const own = live.flatMap((event): OfCampaign<SavedSend>[] => {
    const at = Date.parse(event.at);
    if (event.kind !== "outbound" || (event.source !== "sequence_ai" && event.source !== "sequence_template") ||
        event.runNow || event.priorReplies !== 0 || event.priorSends == null || at + MESSAGE_DAYS * DAY > now) return [];
    // An answer can be missing from a month that hit the limit, so silence
    // there says nothing.
    const until = new Date(at + OUTCOME_DAYS * DAY).toISOString().slice(0, 7);
    if (gapMonths.some((month) => event.at.slice(0, 7) <= month && month <= until)) return [];
    // One lead counts once per message, however often it was enrolled.
    const id = `${event.leadKey}/${event.priorSends}`;
    if (seen.has(id)) return [];
    seen.add(id);
    const talk = following(event, OUTCOME_DAYS).filter((next) => next.kind === "inbound" && sameSender(event, next));
    return [{
      campaignKey: event.campaignKey,
      row: {
        period: Math.floor(at / RESULT_PERIOD_MS),
        score: resultOf(matching(event, MESSAGE_DAYS).map(labelFor), talk.map(labelFor)),
        priorSends: event.priorSends,
        styles: event.styles ?? null,
        window: event.window ?? null,
        localHour: event.localHour ?? null,
      },
    }];
  });
  const sends = [...own.map(({ row }) => row), ...rowsOfDeleted(saved, own)];

  const tried = sends.flatMap((send) => (send.styles ? [{ ...send, styles: send.styles }] : []));
  const trials = [...new Set(tried.map(({ styles }) => styles.message))].sort((a, b) => a - b).flatMap((message) => {
    const rows = tried.filter(({ styles }) => styles.message === message);
    return STYLES.map((style): MessageTrial => {
      const { gain, spread, sure } = difference(rows.map(({ styles, score, period }) => ({
        within: String(period), changed: styles[style], score,
      })));
      const side = (changed: boolean) => {
        const scores = rows.filter(({ styles }) => styles[style] === changed).map(({ score }) => score);
        return {
          sent: scores.length,
          answered: scores.filter((score) => score > 0).length,
          refused: scores.filter((score) => score < 0).length,
        };
      };
      const chance = Math.min(1 - LEAST_SHARE, Math.max(LEAST_SHARE, sure));
      return { message, style, chance, gain, spread, usual: side(false), changed: side(true) };
    });
  });

  // An opener goes out when the lead accepts, so only follow-ups have an hour.
  // The second message always leaves earlier in the day than the third, so
  // each is compared with its own kind.
  const hours: MessageHour[] = [];
  const timed = sends.filter((send) => send.priorSends > 0 && send.localHour != null && send.window);
  for (const window of new Set(timed.map((send) => send.window!))) {
    const rows = timed.filter((send) => send.window === window);
    const [best] = FOLLOW_UP_HOURS.map((start) => ({
      start,
      ...difference(rows.map(({ priorSends, localHour, score, period }) => ({
        within: `${period}/${priorSends}`,
        changed: localHour! >= start && localHour! < start + 3,
        score,
      }))),
    })).sort((a, b) => b.sure - a.sure);
    if (best.sure >= HOUR_CONFIDENCE) hours.push({ window, hour: best.start });
  }
  return { trials, hours, own };
}

// Runs once a day under the same claim as the invite ranking.
export async function loadMessageResults(workspaceId: string, now: number, saved: SavedRows<SavedSend>) {
  const db = getDb();
  let from = "";
  let count = Infinity;
  const query = () => db.collection(OUTREACH_COLLECTION)
    .where("workspaceId", "==", workspaceId)
    .where("kind", "in", ["outbound", "inbound", "classified"])
    .where("at", ">=", from).where("at", "<=", new Date(now).toISOString());
  for (const days of HISTORY_DAYS) {
    from = new Date(now - days * DAY).toISOString();
    count = (await query().limit(MAX_EVENTS + 1).count().get()).data().count;
    if (count <= MAX_EVENTS) break;
  }
  if (count > MAX_EVENTS) throw new Error("More than 20,000 message events in 45 days.");
  if (!count) return learnFromMessages(workspaceId, [], now, [], saved);
  if (!(await reserveBackfeedReads("ranking", count + 1))) throw new Error("Daily Backfeed read limit reached.");
  const gaps = await db.collection("automationLocks").where("backfeedGapMonth", ">=", from.slice(0, 7)).get();
  const snap = await query().select(
    "workspaceId", "at", "historical", "kind", "campaignKey", "senderKey", "leadKey", "messageKey", "previousOutboundKey",
    "source", "styles", "window", "runNow", "priorReplies", "priorSends", "localHour", "characters", "attachments",
    "replyIntent", "interested", "inferredBooking",
  ).limit(count).get();
  return learnFromMessages(
    workspaceId,
    snap.docs.map((doc) => doc.data() as OutreachEvent),
    now,
    gaps.docs.map((doc) => String(doc.get("backfeedGapMonth"))),
    saved,
  );
}

// What Backfeed asks of one lead's next message. Every style has its own draw,
// so all of them are compared over the same messages at once. The draw comes
// from the enrollment, so writing a message again does not roll the dice again.
export async function backfeedForMessage(input: {
  enabled: boolean | undefined;
  campaign: Campaign;
  enrollment: Pick<CampaignEnrollment, "id" | "messageEdits">;
  // The message is the first one from here on. Waits can follow each other.
  fromStepIndex: number;
}): Promise<{ styles?: MessageStyles; hour?: number }> {
  const { campaign, enrollment } = input;
  if (input.enabled !== true) return {};
  const stepIndex = findNextScheduledStepIndex(campaign.steps, input.fromStepIndex);
  const step = campaign.steps[stepIndex];
  if (step?.type !== "message") return {};
  let state: Partial<BackfeedState> | undefined;
  try {
    state = (await getDb().collection(BACKFEED_STATE_COLLECTION).doc(campaign.workspaceId).get()).data();
  } catch (error) {
    console.warn("[backfeed] Could not load message results:", error);
    return {};
  }
  if (state?.mode === "off") return {};
  const hour = state?.messageHours?.find(({ window }) => window === (campaign.sendWindow ?? "always"))?.hour;

  const { writingInstructions, writingRules } = activeWritingRules(campaign, step.writingRules);
  const ownerDecides = step.messageTemplate.trim() || enrollment.messageEdits?.[step.id]?.trim() ||
    writingInstructions?.trim() || writingRules?.writingInstructions?.trim() ||
    writingRules?.exampleMessages?.length || writingRules?.requireClosingQuestion;
  if (ownerDecides) return { hour };

  const message = campaign.steps.slice(0, stepIndex + 1).filter((candidate) => candidate.type === "message").length;
  const draws = (style: (typeof STYLES)[number]) => {
    const chance = state?.messageTrials?.find((trial) => trial.message === message && trial.style === style)?.chance ?? 0.5;
    const draw = outreachEnrollmentKey(campaign.workspaceId, `${enrollment.id}/${message}/${style}`).slice(0, 8);
    return parseInt(draw, 16) / 2 ** 32 < chance;
  };
  return { hour, styles: { message, short: draws("short"), question: draws("question") } };
}
