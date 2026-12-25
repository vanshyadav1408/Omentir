// Backfeed learns, per workspace, which leads turn into a conversation, by how
// they were found and where they are, and says which waiting leads should trade
// invite slots so the likely ones go first. This file is the arithmetic. ./backfeed-run.ts loads the rows
// and applies the trades. The report in ./stats/backfeed.ts is "Backfeed Data".
//
// Everything here works on rows the caller already loaded. It reads nothing,
// writes nothing and calls no model.

import { topicOfSource } from "../competitor-engagement";
import { isLeadExcluded, type ExclusionKeys } from "../exclusions";
import { isWebSignalTrigger } from "../intent-signals";
import { ALSO_POSTS, LINKEDIN_ACTIVITY_WINDOW_DAYS, signalActivitySource } from "../linkedin-activity";
import {
  enrollmentProgressStage,
  leadStage,
  STAGE_ACCEPTED,
  STAGE_REPLIED,
} from "../outreach-stage";
import { resolveLeadCountry } from "./lead-time-zone";
import { isAnonymousLinkedInProfile } from "./outreach-rules";
import { isHotReply, isMeetingBooked, OWNER_MESSAGED_OUTREACH_ERROR } from "./reply-automation-policy";
import { SPACING_MINUTES } from "./send-schedule";
import type { Agent, Campaign, CampaignEnrollment, Conversation, Lead, SendWindow } from "./types";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

// One document per workspace Backfeed ever ran in: what the last run found and
// did. Deleted with the workspace.
export const BACKFEED_STATE_COLLECTION = "backfeedState";
// One document per campaign: what is left of it once its agent is deleted
// (./backfeed-results.ts). Deleted with the workspace.
export const BACKFEED_RESULTS_COLLECTION = "backfeedResults";

// How far back an invite still says something about the next one.
export const BACKFEED_HISTORY_DAYS = 150;
// How much an invite without an answer says after some days. Of the people who
// accept or talk back, 1 - e^(-days / ANSWER_DAYS) have done so by then: about
// 63% after 5 days and 94% after 14. So a new invite hardly counts against its
// kind, and one that waited for weeks counts in full.
const ANSWER_DAYS = 5;
// The leads Backfeed ranks and the ones it leaves alone are compared on invites
// at least this old, so both had the same time to answer.
export const BACKFEED_MATURE_DAYS = 21;
// A lead goes ahead of another when Backfeed is this sure it is the better
// choice. That bar is low on purpose: both leads are invited, only the order
// changes, and a wrong guess soon has its own results against it.
export const BACKFEED_CONFIDENCE = 0.75;
// A lead that is moved back never ends up later than this after the slot it
// held before Backfeed first moved it (backfeedFirstSlot on the enrollment), or
// than its wait for that slot when that is longer (latestSlot).
export const BACKFEED_MAX_DELAY_DAYS = 21;
// The leads Backfeed ranks must have this many answered invites since it began
// acting, and so must the ones it leaves alone, before the two are compared.
export const BACKFEED_ARM_MIN_INVITES = 50;
// How sure Backfeed must be that the leads it ranks are doing worse before it
// stops itself. Far stricter than a trade, because the two are compared
// again every day and the first "worse" is final: at 0.93, 8 workspaces in 10
// where nothing was wrong stopped themselves within a year of daily looks. At
// this level about 1 in 20 does, and a real drop of 8 points is still caught.
export const BACKFEED_PAUSE_CONFIDENCE = 0.999;
// The tick only touches rows that are due, so rows this close stay put.
const DUE_MARGIN_MS = HOUR_MS;
// What the tick writes on a waiting row while its sender has no connected
// account (automation.ts). It says nothing about the lead, and the tick only
// clears it when the row is sent.
export const MISSING_ACCOUNT_ERROR = "No connected LinkedIn account.";

// How much better a kind does than a lead from a plain search, in log odds,
// until the sender's own results say otherwise. Measured on Omentir's own two
// accounts up to December 2026, against searched leads of the same sender and
// fortnight. 231 people who had commented and 75 who had posted accepted 0.9 to
// 1 more (50% and 48% against 29% and 31%) and, once connected, talked back 1.3
// to 1.5 more. Searched people who post (poster) were measured on few invites
// and start lower. Reactions and news were never measured. They start at half of
// that, enough to be tried early.
const HEAD_START: Record<string, number> = {
  comment: 0.9, topic: 0.9, post: 0.9, poster: 0.75, reaction: 0.45, news: 0.45,
};
// What a searched lead does: accepts the invite, and talks once connected.
const SEARCH_RATE = { accepted: 0.28, talked: 0.1 };
// How many invites' worth of weight each level gives to the one above it: a
// workspace to the rates above, a sender to its workspace, a kind to its sender
// and a country to its kind. Replayed week by week on 150 days of invites, any
// weight from 25 to 120 for the country put the leads who accepted and talked
// ahead more often than none did. Job title, seniority, fit score and the agent
// that found the lead did not, so they are not used.
const LEVEL_STRENGTH = [4, 30, 20, 40];

export type BackfeedOutcome = "accepted" | "interested" | "negative";

export type BackfeedInvite = {
  // The enrollment, which decides the side of the comparison (backfeedArm).
  id: string;
  leadId: string;
  sentAt: number;
  // How long an answer had the time to arrive and be seen.
  waitedDays: number;
  // See backfeedPath.
  path: string[];
  accepted: boolean;
  replied: boolean;
  interested: boolean;
  negative: boolean;
  meeting: boolean;
};

// What Backfeed learns from an invite, also one of a deleted agent.
export type BackfeedResult = Pick<BackfeedInvite, "path" | "waitedDays" | "accepted" | "replied" | "negative">;

const IMPORT_REASON = "Imported by the user from ";

// How a lead was found, as far as that says who answers. What they did on
// LinkedIn, or news about them, is a reason to write for a month. Before and
// after that they are like any searched lead. signalAt is set while it lasts.
//
// The two groups backfeed-finder.ts looks for have a kind of their own, so it
// goes by what they did and not by what other agents found.
export function backfeedKind(
  lead: Pick<Lead, "signalType" | "signalSource" | "signalObservedAt" | "leadReason">,
  at: number,
): { kind: string; signalAt?: number } {
  const reason = lead.leadReason || "";
  if (reason.startsWith(IMPORT_REASON)) return { kind: /csv/i.test(reason) ? "csv" : "linkedin_import" };
  const signal = { signalType: lead.signalType ?? "", signalSource: lead.signalSource ?? "" };
  const kind = topicOfSource(signal.signalSource) ? "topic"
    : signal.signalSource.endsWith(ALSO_POSTS) ? "poster"
    : signalActivitySource(signal) ?? (isWebSignalTrigger(signal.signalType) ? "news" : undefined);
  const signalAt = Date.parse(lead.signalObservedAt ?? "");
  const current = signalAt <= at && at - signalAt <= LINKEDIN_ACTIVITY_WINDOW_DAYS * DAY_MS;
  return kind && current ? { kind, signalAt } : { kind: "search" };
}

// What a lead is judged by, from wide to narrow: who invites it, how it was
// found and its country, when its location names one.
export function backfeedPath(
  senderId: string,
  lead: Parameters<typeof backfeedKind>[0] & Pick<Lead, "location">,
  at: number,
) {
  const country = resolveLeadCountry(lead.location);
  return [senderId, backfeedKind(lead, at).kind, ...(country ? [country] : [])];
}

export function inviteAccepted(
  enrollment: Pick<CampaignEnrollment, "status" | "lastError" | "connectionSentAt">,
  leadOutreachStatus: string | undefined,
) {
  // The owner messaged this lead by hand, which LinkedIn only allows between
  // connections. That takeover wrote "stopped" on the lead and the enrollment
  // (see takeover-counts.ts), so the error text is all that still proves it.
  if (enrollment.lastError === OWNER_MESSAGED_OUTREACH_ERROR) return true;
  // Either record can be the one that remembers the accept. currentStepIndex is
  // not evidence: editing a sequence has moved it for leads nobody contacted.
  return (
    Math.max(
      enrollmentProgressStage(enrollment.status, enrollment.connectionSentAt),
      leadStage(leadOutreachStatus),
    ) >= STAGE_ACCEPTED
  );
}

export function inviteReplied(
  enrollment: Pick<CampaignEnrollment, "status" | "connectionSentAt">,
  leadOutreachStatus: string | undefined,
) {
  return (
    Math.max(
      enrollmentProgressStage(enrollment.status, enrollment.connectionSentAt),
      leadStage(leadOutreachStatus),
    ) >= STAGE_REPLIED
  );
}

// What the lead's replies came to. Acceptance alone can favor people who accept
// anyone and never talk, so these are counted next to it.
export function replyFacts(
  conversation:
    | Pick<
        Conversation,
        | "messages" | "replyIntent" | "replyIntentConfidence" | "replyIntentAt"
        | "meetingBookedAt" | "interestedAt" | "refusedAt"
      >
    | undefined,
) {
  const lastInboundAt = conversation?.messages?.findLast(
    (message) => message.direction === "inbound",
  )?.createdAt;
  if (!conversation || !lastInboundAt) {
    return { replied: false, interested: false, negative: false, meeting: false };
  }
  // replyIntent is the newest label only. One older than the newest reply
  // describes an earlier message, so that reply counts as one with no label.
  const current = Boolean(conversation.replyIntentAt && conversation.replyIntentAt >= lastInboundAt);
  const intent = current ? conversation.replyIntent : undefined;
  const confidence = conversation.replyIntentConfidence;
  const meeting = Boolean(conversation.meetingBookedAt) || isMeetingBooked(intent, confidence);
  return {
    replied: true,
    interested: meeting || Boolean(conversation.interestedAt) || isHotReply(intent, confidence),
    negative: Boolean(conversation.refusedAt) || intent === "negative",
    meeting,
  };
}

// Which side of the comparison an enrollment is on, from its id, so nothing
// has to be stored and every reader agrees. One lead in five is control: it
// keeps the order it has today and is never ranked, so the two sides never
// compete for the same leads and their results can be compared.
export function backfeedArm(enrollmentId: string): "control" | "treated" {
  const text = `backfeed:${enrollmentId}`;
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  // Not the low bits: multiplying by an odd number keeps the lowest, so it is
  // only the parity of the characters, the same bit abVariantFor reads. The
  // comparison would then be the A/B side over again.
  return (hash >>> 16) % 5 === 0 ? "control" : "treated";
}

// n counts an invite without an answer for as much as its silence says.
// headStart is the total HEAD_START of the invites behind that count.
type Tally = { n: number; hits: number; headStart: number };

export type BackfeedModel = Map<string, { accepted: Tally; talked: Tally }>;

const pathKey = (path: string[], length = path.length) => path.slice(0, length).join("\u001f");

// Counts at every level of the path, so each can fall back on the one above.
// Only someone who accepted can talk, so talking is counted among those.
export function buildBackfeedModel(invites: BackfeedResult[]): BackfeedModel {
  const model: BackfeedModel = new Map();
  for (const { path, waitedDays, accepted, replied, negative } of invites) {
    const silence = 1 - Math.exp(-waitedDays / ANSWER_DAYS);
    for (let length = 0; length <= path.length; length += 1) {
      const key = pathKey(path, length);
      const node = model.get(key) ?? {
        accepted: { n: 0, hits: 0, headStart: 0 }, talked: { n: 0, hits: 0, headStart: 0 },
      };
      const count = (tally: Tally, answered: boolean, hit: boolean) => {
        const weight = answered ? 1 : silence;
        tally.n += weight;
        tally.hits += Number(hit);
        tally.headStart += weight * (HEAD_START[path[1]] ?? 0);
      };
      count(node.accepted, accepted, accepted);
      if (accepted) count(node.talked, replied, replied && !negative);
      model.set(key, node);
    }
  }
  return model;
}

export type BackfeedEstimate = { mean: number; variance: number };

const shift = (rate: number, by: number) => 1 / (1 + (1 / rate - 1) * Math.exp(-by));

// The rate Backfeed expects for a lead, and how unsure it is. Each level starts
// from the one above it, moved by how the two mixes of leads are known to
// differ, and its own count pulls it from there: a kind with no invites gets
// exactly its head start, one with many gets close to what it did. A lead
// without a known country counts as one from a country that was never tried.
//
// Only leads of one sender are ever compared, and they share the doubt about
// that sender. So the variance starts at the kind, and the country adds its own.
export function backfeedEstimate(
  model: BackfeedModel,
  path: string[],
  outcome: keyof typeof SEARCH_RATE,
): BackfeedEstimate {
  let mean = SEARCH_RATE[outcome];
  let headStart = 0;
  let variance = 0;
  for (const [level, strength] of LEVEL_STRENGTH.entries()) {
    const seen = level <= path.length ? model.get(pathKey(path, level))?.[outcome] : undefined;
    const { n, hits, headStart: total } = seen ?? { n: 0, hits: 0, headStart: 0 };
    const own = level > 1 ? HEAD_START[path[1]] ?? 0 : n ? total / n : headStart;
    const weight = n + strength;
    mean = (hits + strength * shift(mean, own - headStart)) / weight;
    if (level > 1) variance = (mean * (1 - mean)) / (weight + 1) + variance * (strength / weight) ** 2;
    headStart = own;
  }
  return { mean, variance };
}

// The chance that an invite to this lead becomes a conversation: the lead
// accepts, and then says something other than no. Acceptance alone would favor
// people who accept anyone and never talk.
export function backfeedChance(model: BackfeedModel, path: string[]): BackfeedEstimate {
  const accepts = backfeedEstimate(model, path, "accepted");
  const talks = backfeedEstimate(model, path, "talked");
  return {
    mean: accepts.mean * talks.mean,
    variance:
      accepts.mean ** 2 * talks.variance + talks.mean ** 2 * accepts.variance + accepts.variance * talks.variance,
  };
}

function betaVariance(alpha: number, beta: number) {
  const total = alpha + beta;
  return (alpha * beta) / (total * total * (total + 1));
}

// Abramowitz and Stegun 7.1.26, good to about 1e-7.
export function normalCdf(z: number) {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly =
    t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

// How likely the first rate is truly higher than the second.
export function probabilityHigher(first: BackfeedEstimate, second: BackfeedEstimate) {
  const spread = Math.sqrt(first.variance + second.variance);
  if (!(spread > 0)) return first.mean > second.mean ? 1 : first.mean < second.mean ? 0 : 0.5;
  return normalCdf((first.mean - second.mean) / spread);
}

export type BackfeedWaiting = {
  id: string;
  senderId: string;
  slotAt: number;
  path: string[];
  // Set while the lead has a reason to write now (backfeedKind).
  signalAt?: number;
  // False for a row that must keep its slot: parked, failed, mid-send, or one
  // the tick will stop when it comes due.
  movable: boolean;
  // The latest slot this row may be moved back to (latestSlot).
  latestAt: number;
};

// The latest slot a lead may be moved back to, from the slot it first held and
// the day it joined the line. In a line of months, three weeks are used up
// after a few of them: each lead that goes ahead takes its whole wait from the
// ones it passes. So there a lead may wait as long again as it was going to.
export function latestSlot(firstSlotAt: number, joinedAt: number) {
  return firstSlotAt + Math.max(BACKFEED_MAX_DELAY_DAYS * DAY_MS, firstSlotAt - joinedAt || 0);
}

export type BackfeedMove = {
  // The first lead goes ahead: it takes the slot of the second, the second
  // takes the slot of the third and so on, and the last one gets the slot the
  // first one leaves.
  rows: BackfeedWaiting[];
  confidence: number;
};

// The waiting invites that will not go out at the time they hold: the ones past
// their day's limit, and the ones too close behind another. When those come due
// the tick gives them a new time after everything already planned, which can be
// months away, so a lead must never be moved into such a place.
export function crowdedInvites(input: {
  waiting: Pick<BackfeedWaiting, "id" | "senderId" | "slotAt">[];
  nowMs: number;
  // The workspace-local day the limit is counted by.
  dayOf: (ms: number) => string;
  dailyLimit: number;
  // How many invites each sender has already sent today.
  sentToday: Map<string, number>;
}): Set<string> {
  const today = input.dayOf(input.nowMs);
  const used = new Map<string, number>();
  const lastSlot = new Map<string, number>();
  const crowded = new Set<string>();
  for (const { id, senderId, slotAt } of [...input.waiting].sort((a, b) => a.slotAt - b.slotAt || a.id.localeCompare(b.id))) {
    const day = input.dayOf(Math.max(slotAt, input.nowMs));
    const key = pathKey([senderId, day]);
    const count = used.get(key) ?? (day === today ? input.sentToday.get(senderId) ?? 0 : 0);
    const tooClose = slotAt - (lastSlot.get(senderId) ?? -Infinity) < SPACING_MINUTES * 60_000;
    if (count >= input.dailyLimit || tooClose) {
      crowded.add(id);
    } else {
      used.set(key, count + 1);
      lastSlot.set(senderId, slotAt);
    }
  }
  return crowded;
}

// Which waiting leads trade invite slots today. The leads of a trade all share
// one sender and the slots only change hands, so the daily cap and the spacing
// between sends are the same before and after.
//
// A new lead joins the end of the line, which can be months away, and no lead
// may be moved back past its latestAt for it. So the slot it leaves goes to a
// lead that may wait that long, the slot of that one to the next, and so on
// until one of them leaves a place at the front.
export function planBackfeedMoves(input: {
  // Without the crowdedInvites.
  waiting: BackfeedWaiting[];
  model: BackfeedModel;
  nowMs: number;
  // How many of a sender's next invites are up for trade: the ones that go out
  // before the next daily run, plus a day of margin (two days of the invite
  // cap).
  nearPerSender: number;
  // Whether this lead may be sent at that time (its campaign's send window in
  // its own time zone). Every lead of a trade must pass for the slot it gets.
  canTake?: (row: BackfeedWaiting, slotAt: number) => boolean;
}): BackfeedMove[] {
  const canTake = input.canTake ?? (() => true);
  const chances = new Map<BackfeedWaiting, BackfeedEstimate>();
  const chance = (row: BackfeedWaiting) => {
    const known = chances.get(row) ?? backfeedChance(input.model, row.path);
    chances.set(row, known);
    return known;
  };
  const tradable = (row: BackfeedWaiting) =>
    row.movable && backfeedArm(row.id) === "treated" && row.slotAt > input.nowMs + DUE_MARGIN_MS;
  // A lead with a reason to write now is never moved back: it would be gone.
  const mayWait = (row: BackfeedWaiting) => tradable(row) && row.signalAt === undefined;
  const sure = (lead: BackfeedWaiting, over: BackfeedWaiting) => probabilityHigher(chance(lead), chance(over));
  // Someone with a reason to write now only needs the better chance, which is
  // also what the lead finder looks for them by (groupsToLookFor). Held to more,
  // a group with bad luck at first would wait in a long line until its reasons
  // are gone, and no new result could ever clear it.
  const mayPass = (lead: BackfeedWaiting, over: BackfeedWaiting) =>
    lead.signalAt === undefined
      ? sure(lead, over) >= BACKFEED_CONFIDENCE
      : chance(lead).mean > chance(over).mean;

  const bySender = new Map<string, BackfeedWaiting[]>();
  for (const row of input.waiting) {
    const list = bySender.get(row.senderId) ?? [];
    list.push(row);
    bySender.set(row.senderId, list);
  }
  const moves: BackfeedMove[] = [];
  for (const rows of bySender.values()) {
    // Every row holds a place in line, including the ones that cannot trade.
    const line = [...rows].sort((a, b) => a.slotAt - b.slotAt || a.id.localeCompare(b.id));
    // At the front the weakest lead gives up its place first. Further back the
    // soonest one does, so as few leads as possible change places.
    const front = line
      .slice(0, input.nearPerSender)
      .filter(mayWait)
      .sort((a, b) => chance(a).mean - chance(b).mean || a.slotAt - b.slotAt);
    const places = new Set(front);
    const behind = line.slice(input.nearPerSender).filter(tradable);
    const mayMoveBack = [...front, ...behind.filter(mayWait)];
    // The best lead goes first, the one with the newest signal among equals.
    behind.sort(
      (a, b) => chance(b).mean - chance(a).mean || (b.signalAt ?? 0) - (a.signalAt ?? 0) || a.slotAt - b.slotAt,
    );
    const used = new Set<BackfeedWaiting>();
    for (const lead of behind) {
      if (!places.size) break;
      if (used.has(lead)) continue;
      // Most leads in a long line pass nobody at the front, and looking for a
      // way there compares each of them with thousands of others.
      if (![...places].some((row) => mayPass(lead, row))) continue;
      const back: BackfeedWaiting[] = [];
      for (let slotAt = lead.slotAt; !places.has(back[0]); slotAt = back[0].slotAt) {
        const next = mayMoveBack.find(
          (row) =>
            row.slotAt < slotAt && slotAt <= row.latestAt && !used.has(row) &&
            mayPass(lead, row) && canTake(row, slotAt) &&
            (!places.has(row) || canTake(lead, row.slotAt)),
        );
        if (!next) break;
        back.unshift(next);
      }
      if (!places.has(back[0])) continue;
      const trade = [lead, ...back];
      for (const row of trade) {
        used.add(row);
        places.delete(row);
      }
      moves.push({ rows: trade, confidence: sure(lead, back[0]) });
    }
  }
  return moves;
}

export type BackfeedHistoryRow = Pick<
  CampaignEnrollment,
  "id" | "leadId" | "status" | "lastError" | "connectionSentAt" | "updatedAt"
> & {
  // The LinkedIn account the tick would use for this row, resolved the way the
  // tick resolves it. Two stored account ids of one person are one sender.
  senderId: string;
  senderConnected: boolean;
};

type HistoryLead = Pick<
  Lead,
  "outreachStatus" | "signalType" | "signalSource" | "signalObservedAt" | "leadReason" | "location"
>;
type HistoryThread = Parameters<typeof replyFacts>[0];

export type BackfeedLeftOut = {
  // A second invite to the same person would count one answer twice.
  duplicate: number;
  missingLead: number;
};

// The invites Backfeed learns from: every one sent inside the history window.
// An open invite is part of that from its first day, for as much as its silence
// says. Waiting for the give-up date instead lost more than half of them, and
// the ones it kept looked accepted far too often, because an unanswered invite
// of a paused agent is never given up on.
export function backfeedInvites(input: {
  rows: BackfeedHistoryRow[];
  leads: Map<string, HistoryLead>;
  // Reply threads by lead id. Needed for every accepted invite: the status
  // fields can forget a reply, the thread cannot.
  threads: Map<string, HistoryThread>;
  nowMs: number;
}): { invites: BackfeedInvite[]; leftOut: BackfeedLeftOut } {
  const { nowMs } = input;
  const oldest = nowMs - BACKFEED_HISTORY_DAYS * DAY_MS;
  const leftOut: BackfeedLeftOut = { duplicate: 0, missingLead: 0 };
  const sent = input.rows
    .map((row) => ({ row, sentAt: Date.parse(row.connectionSentAt || "") }))
    .filter(({ sentAt }) => sentAt >= oldest && sentAt <= nowMs)
    .sort((a, b) => a.sentAt - b.sentAt || a.row.id.localeCompare(b.row.id));

  // The tick checks every open invite of a connected account for an answer,
  // also those of a paused agent or campaign. A disconnected account was last
  // known to work when it sent its last invite. An invite that is no longer
  // open was watched until it was closed.
  const lastSentAt = new Map(sent.map(({ row, sentAt }) => [row.senderId, sentAt]));
  const watchedUntil = (row: BackfeedHistoryRow) =>
    row.status !== "connection_sent" ? Date.parse(row.updatedAt)
      : row.senderConnected ? nowMs : lastSentAt.get(row.senderId)!;

  const seenLeads = new Set<string>();
  const invites: BackfeedInvite[] = [];
  for (const { row, sentAt } of sent) {
    const lead = input.leads.get(row.leadId);
    if (!lead) {
      leftOut.missingLead += 1;
      continue;
    }
    if (seenLeads.has(row.leadId)) {
      leftOut.duplicate += 1;
      continue;
    }
    seenLeads.add(row.leadId);
    const facts = replyFacts(input.threads.get(row.leadId));
    invites.push({
      id: row.id,
      leadId: row.leadId,
      sentAt,
      // A date that cannot be read says nothing, so it counts as no wait.
      waitedDays: Math.max(0, (watchedUntil(row) || sentAt) - sentAt) / DAY_MS,
      path: backfeedPath(row.senderId, lead, sentAt),
      accepted: inviteAccepted(row, lead.outreachStatus),
      replied: facts.replied || inviteReplied(row, lead.outreachStatus),
      interested: facts.interested,
      negative: facts.negative,
      meeting: facts.meeting,
    });
  }
  return { invites, leftOut };
}

// Why a waiting invite has to keep its slot, or "" when it may trade. A row
// the tick will stop or park when it comes due must not be moved ahead: the
// slot would go out empty and the lead it displaced would wait for nothing.
// The checks follow runEnrollment in automation.ts, in its order.
export function backfeedHeldReason(input: {
  enrollment: Pick<CampaignEnrollment, "pendingAction" | "inviteCooldownParkedAt" | "lastError" | "nextActionAt">;
  campaign: Pick<Campaign, "groupId">;
  lead:
    | Pick<Lead, "outreachStatus" | "groupIds" | "sourceAgentId" | "name" | "linkedInUrl" | "company" | "location">
    | undefined;
  agents: Map<string, Pick<Agent, "status" | "leadsOnly">>;
  exclusions: ExclusionKeys;
  senderUsable: boolean;
  // The sender's invite breaker is on: its rows get parked as they come due.
  senderCoolingDown: boolean;
  nowMs: number;
}): string {
  const { enrollment, lead } = input;
  if (!input.senderUsable) return "no connected LinkedIn account";
  if (input.senderCoolingDown) return "LinkedIn invite limit";
  if (!lead) return "lead deleted";
  if (lead.outreachStatus !== "new") return "lead already in outreach";
  if (!(lead.groupIds || []).includes(input.campaign.groupId)) return "lead left the group";
  if (lead.sourceAgentId) {
    const agent = input.agents.get(lead.sourceAgentId);
    if (!agent) return "agent deleted";
    if (agent.leadsOnly) return "leads-only agent";
    if (agent.status === "paused") return "agent paused";
  }
  if (isLeadExcluded(lead, input.exclusions)) return "blocked in Settings";
  if (isAnonymousLinkedInProfile(lead)) return "anonymized profile";
  if (enrollment.pendingAction) return "mid-send";
  if (enrollment.inviteCooldownParkedAt) return "LinkedIn invite limit";
  // The time of a row that just failed is a retry, at most a day away, and not
  // a planned slot. The text stays until the invite goes out, so further ahead
  // than that it is an old failure on a row that has a slot again. The one text
  // that is not about the lead also stays on healthy rows after a reconnect.
  if (
    enrollment.lastError && enrollment.lastError !== MISSING_ACCOUNT_ERROR &&
    Date.parse(enrollment.nextActionAt) <= input.nowMs + DAY_MS
  ) {
    return "failed";
  }
  return "";
}

export type BackfeedArmCounts = {
  invites: number;
  accepted: number;
  interested: number;
  negative: number;
};

export type BackfeedArms = {
  treated: BackfeedArmCounts;
  control: BackfeedArmCounts;
  // How likely the leads Backfeed ranks accept more than the ones it leaves
  // alone. Null until both sides have BACKFEED_ARM_MIN_INVITES.
  sure: number | null;
  // Set when the ranked leads are clearly doing worse on that outcome.
  worse: "" | BackfeedOutcome;
};

export function plainRate(hits: number, trials: number): BackfeedEstimate {
  return {
    mean: (hits + 1) / (trials + 2),
    variance: betaVariance(hits + 1, trials - hits + 1),
  };
}

// Is ranking doing harm? Compares the invites sent since Backfeed began acting,
// by side. The sides are split at random and never trade leads, so a difference
// between them is Backfeed's doing or luck, nothing else.
//
// Null once that start is older than the invites that are still loaded. The
// ranked side sends its best leads first, so without those first weeks it would
// look worse than it is.
export function compareBackfeedArms(invites: BackfeedInvite[], sinceMs: number, nowMs: number): BackfeedArms | null {
  if (sinceMs < nowMs - BACKFEED_HISTORY_DAYS * DAY_MS) return null;
  const empty = (): BackfeedArmCounts => ({ invites: 0, accepted: 0, interested: 0, negative: 0 });
  const arms = { treated: empty(), control: empty() };
  for (const invite of invites) {
    if (invite.sentAt < sinceMs || invite.sentAt > nowMs - BACKFEED_MATURE_DAYS * DAY_MS) continue;
    const counts = arms[backfeedArm(invite.id)];
    counts.invites += 1;
    if (invite.accepted) counts.accepted += 1;
    if (invite.interested) counts.interested += 1;
    if (invite.negative) counts.negative += 1;
  }
  const { treated, control } = arms;
  if (Math.min(treated.invites, control.invites) < BACKFEED_ARM_MIN_INVITES) {
    return { treated, control, sure: null, worse: "" };
  }
  const sure = probabilityHigher(
    plainRate(treated.accepted, treated.invites),
    plainRate(control.accepted, control.invites),
  );
  const perAccept = (counts: BackfeedArmCounts) =>
    plainRate(counts.negative, Math.max(counts.accepted, counts.negative));
  // Interested replies are measured per invite, and each side has at least
  // BACKFEED_ARM_MIN_INVITES, so this level already takes a dozen replies.
  // Negative ones are measured per accepted invite, which can be a handful:
  // four accepts that all complained would pass, so those need a minimum.
  const worse: BackfeedArms["worse"] =
    1 - sure >= BACKFEED_PAUSE_CONFIDENCE
      ? "accepted"
      : probabilityHigher(
            plainRate(control.interested, control.invites),
            plainRate(treated.interested, treated.invites),
          ) >= BACKFEED_PAUSE_CONFIDENCE
        ? "interested"
        : treated.negative >= 5 &&
            probabilityHigher(perAccept(treated), perAccept(control)) >= BACKFEED_PAUSE_CONFIDENCE
          ? "negative"
          : "";
  return { treated, control, sure, worse };
}

// How to put back the waiting invites Backfeed moved. Each sender's moved rows
// share out the slots they hold now in the order of the slots they held before
// Backfeed touched them. Writing the old times back would be wrong: a row's
// partner may have been sent since, and its old slot may be in the past. This
// way no time is invented, so the daily cap and the spacing stay as they are.
//
// canTake is the test a trade makes: whether that lead may be sent at that
// time (its campaign's send window in its own time zone). A row that would get
// a slot it may not be sent in is left out and keeps the slot it holds, which
// passed that test when it was traded. Otherwise the tick would find the row
// outside its window when it came due and plan it a new time at the end of
// the line.
//
// Sharing out can hand a row a later slot than its own old one, once its
// partner has been sent. The limit on a trade holds here too: a row is left
// out of a slot later than both its old slot and its latestSlot. Its own old
// slot is always allowed, so a row the tick had re-planned past that limit can
// still be put back.
export function planBackfeedRestore(
  rows: Array<{ id: string; sender: string; slot: string; from: string; firstSlot?: string; createdAt?: string }>,
  canTake: (id: string, slot: string) => boolean = () => true,
): Array<{ id: string; slot: string }> {
  const tooLate = (row: (typeof rows)[number], slot: string) => {
    const firstAt = Date.parse(row.firstSlot ?? "");
    if (!Number.isFinite(firstAt)) return false;
    return Date.parse(slot) > Math.max(Date.parse(row.from), latestSlot(firstAt, Date.parse(row.createdAt ?? "")));
  };
  const bySender = new Map<string, typeof rows>();
  for (const row of rows) {
    const group = bySender.get(row.sender) ?? [];
    group.push(row);
    bySender.set(row.sender, group);
  }
  const plan: Array<{ id: string; slot: string }> = [];
  for (let group of bySender.values()) {
    for (;;) {
      const slots = group.map((row) => row.slot).sort((a, b) => Date.parse(a) - Date.parse(b));
      const order = [...group].sort(
        (a, b) => Date.parse(a.from) - Date.parse(b.from) || a.id.localeCompare(b.id),
      );
      const shared = order.map((row, index) => ({ row, slot: slots[index] }));
      const refused = new Set(
        shared
          .filter(({ row, slot }) => slot !== row.slot && (tooLate(row, slot) || !canTake(row.id, slot)))
          .map(({ row }) => row.id),
      );
      if (!refused.size) {
        for (const { row, slot } of shared) plan.push({ id: row.id, slot });
        break;
      }
      group = group.filter((row) => !refused.has(row.id));
    }
  }
  return plan;
}

// watching: it learns, and no waiting lead was worth moving yet. acting: it has
// moved invites. paused: it stopped moving them, because the leads it ranked did
// clearly worse than the ones it left alone, and it stays stopped until the
// owner switches Backfeed off and on. The lead finder then looks for nobody in
// particular either. Learning from messages goes on.
export type BackfeedMode = "off" | "watching" | "acting" | "paused";

export type BackfeedReason =
  | "switched_off"
  | "nothing_to_move"
  | "ranking"
  | "worse_accepted"
  | "worse_interested"
  | "worse_negative";

// What each kind of lead has done in this workspace, all senders together, and
// the chance Backfeed gives the next one of becoming a conversation. A country
// inside a kind gets its own row once it has enough invites to say something.
export type BackfeedKindResult = {
  kind: string;
  country?: string;
  invites: number;
  accepted: number;
  talked: number;
  chance: number;
};
const COUNTRY_MIN_INVITES = 20;

export function backfeedKindResults(invites: BackfeedResult[]): BackfeedKindResult[] {
  const all = invites.map((invite) => ({ ...invite, path: ["", ...invite.path.slice(1)] }));
  const model = buildBackfeedModel(all);
  const rows = new Map<string, BackfeedKindResult>();
  for (const { path, accepted, replied, negative } of all) {
    for (let length = 2; length <= path.length; length += 1) {
      const key = pathKey(path, length);
      const [, kind, country] = path.slice(0, length);
      const row = rows.get(key) ?? {
        kind, ...(country ? { country } : {}), invites: 0, accepted: 0, talked: 0,
        chance: backfeedChance(model, path.slice(0, length)).mean,
      };
      row.invites += 1;
      row.accepted += Number(accepted);
      row.talked += Number(accepted && replied && !negative);
      rows.set(key, row);
    }
  }
  return [...rows.values()]
    .filter((row) => !row.country || row.invites >= COUNTRY_MIN_INVITES)
    .sort((a, b) => b.chance - a.chance);
}

type MessageSide = { sent: number; answered: number; refused: number };

// One style on one message of the sequence, as the last daily run left it
// (backfeed-messages.ts).
export type MessageTrial = {
  message: number;
  style: "short" | "question";
  // The share of new messages written in the new style: how likely it is the
  // better one here, never under 0.1 or over 0.9.
  chance: number;
  // How much more an average message in the new style brought, and how unsure
  // that is.
  gain: number;
  spread: number;
  usual: MessageSide;
  changed: MessageSide;
};

export type MessageHour = { window: SendWindow; hour: number };

// The document in BACKFEED_STATE_COLLECTION, keyed by workspace id.
export type BackfeedState = {
  workspaceId: string;
  mode: BackfeedMode;
  reason: BackfeedReason;
  // The workspace-local day of the last run: one run a day.
  lastRunDay?: string;
  // Cleared when a run finishes or is superseded by an undo.
  runId?: string;
  lastRunAt?: string;
  lastError?: string;
  messageTrials?: MessageTrial[];
  // The follow-up hours that brought better answers. A list, not a map: the run
  // saves with a merge, which would keep an hour that no longer holds.
  messageHours?: MessageHour[];
  messageError?: string;
  // When the lead finder may next read posts about one of the product's
  // keywords, and when an agent, by its id, may next read about any.
  topics?: Record<string, number>;
  // When it first traded slots. The leads it ranks and the ones it leaves alone
  // are compared on invites sent from here.
  actingSince?: string;
  // Moved rows an undo could not write yet.
  restoreLeft?: number;
  restoreRetryAt?: string;
  counted: number;
  accepted: number;
  kinds?: BackfeedKindResult[];
  waiting: number;
  movedLastRun: number;
  movedTotal: number;
  arms: BackfeedArms | null;
  updatedAt: string;
};
