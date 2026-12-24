// Backfeed learns, per workspace, which kinds of leads accept invites, and
// says which waiting leads should trade invite slots so the kinds that accept
// more go first. This file is the arithmetic. ./backfeed-run.ts loads the rows
// and applies the trades. The report in ./stats/backfeed.ts is "Backfeed Data".
//
// Everything here works on rows the caller already loaded. It reads nothing,
// writes nothing and calls no model.

import { isLeadExcluded, type ExclusionKeys } from "../exclusions";
import {
  enrollmentProgressStage,
  leadStage,
  STAGE_ACCEPTED,
  STAGE_REPLIED,
} from "../outreach-stage";
import { isAnonymousLinkedInProfile } from "./outreach-rules";
import {
  isHotReply,
  isMeetingBooked,
  OWNER_MESSAGED_OUTREACH_ERROR,
  USER_STOPPED_OUTREACH_ERROR,
} from "./reply-automation-policy";
import type { Agent, Campaign, CampaignEnrollment, Conversation, Lead } from "./types";

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const HOUR_MS = 3_600_000;

// One document per workspace that ever switched Backfeed on: what the last run
// found and did. Deleted with the workspace.
export const BACKFEED_STATE_COLLECTION = "backfeedState";

// The back-test needs 100 answered invites before the first week it scores, and
// 8 comparable sender-weeks for a range. One steady sender gets there in 150 days.
export const BACKFEED_HISTORY_DAYS = 150;
// An unanswered invite counts against its kind only from the day Omentir gives
// up on it (CONNECTION_GIVE_UP_DAYS in automation.ts). Before that it is open.
export const BACKFEED_MATURE_DAYS = 21;
// A lead moves ahead only when Backfeed is this sure its kind accepts more.
// Below that the queue keeps the order it already has. A kind's own invites
// count again at every level above it, which makes the number a little too
// sure: measured on simulated workspaces, a stated 0.93 is right 9 times in 10.
export const BACKFEED_CONFIDENCE = 0.93;
// A kind is held back when it is this likely to bring fewer interested replies
// or more negative ones than the kind it would displace.
export const BACKFEED_GUARD = 0.8;
// One reply sits about one standard deviation above none, which reads as 0.85
// whatever the sample sizes. A guard needs this many replies behind it.
const GUARD_MIN_REPLIES = 5;
// Two kinds are compared where their paths part. Both need this many answered
// invites there, so an untried kind neither jumps ahead nor gets pushed back
// on a borrowed rate: it keeps its place until it has been tried.
export const BACKFEED_MIN_INVITES = 20;
// Each pair here uses a different accepted and unanswered invite. One lucky
// acceptance compared with a hundred misses is still only one observation.
const MIN_DISTINCT_PAIRS = 20;
// A lead that is moved back never ends up later than this after the slot it
// held before Backfeed first moved it (backfeedFirstSlot on the enrollment).
export const BACKFEED_MAX_DELAY_DAYS = 21;
// The treated half must have this many answered invites since Backfeed began
// acting, and so must the other half, before the two are compared.
export const BACKFEED_ARM_MIN_INVITES = 50;
// How sure Backfeed must be that the half it ranks is doing worse before it
// stops itself. Far stricter than a trade, because the halves are compared
// again every day and the first "worse" is final: at 0.93, 8 workspaces in 10
// where nothing was wrong stopped themselves within a year of daily looks. At
// this level about 1 in 20 does, and a real drop of 8 points is still caught.
export const BACKFEED_PAUSE_CONFIDENCE = 0.999;
// The back-test also runs again every day, on nearly the same invites, so one
// good day proves little: where kinds do not differ at all, 4 workspaces in 10
// read "proven" on some day out of 90. Nothing moves until the scores have
// been proven on this many daily runs in a row.
export const BACKFEED_PROVEN_DAYS = 14;
// The tick only touches rows that are due, so rows this close stay put.
const DUE_MARGIN_MS = HOUR_MS;
// What the tick writes on a waiting row while its sender has no connected
// account (automation.ts). It says nothing about the lead, and the tick only
// clears it when the row is sent.
export const MISSING_ACCOUNT_ERROR = "No connected LinkedIn account.";

// What a lead's kind is made of, broadest first. A kind with little history
// falls back on the level above it.
export const BACKFEED_LEVELS = ["sender", "signal", "campaign", "fit"] as const;

// How many invites' worth of weight the level above gets at each level, from
// strength = p(1-p) / sd^2. 30 says groups at that level truly differ by about
// 8 points of acceptance, 60 by about 6.
const LEVEL_STRENGTH = [30, 30, 30, 60];
// A workspace with no invites yet starts from these.
const ROOT_STRENGTH = 4;
const ROOT_RATE: Record<BackfeedOutcome, number> = {
  accepted: 0.25,
  interested: 0.03,
  negative: 0.03,
};

export type BackfeedOutcome = "accepted" | "interested" | "negative";

export type BackfeedInvite = {
  // The enrollment, which decides the half of the comparison (backfeedArm).
  id: string;
  leadId: string;
  sentAt: number;
  // [sender, signal, campaign, fit], see backfeedPath.
  path: string[];
  accepted: boolean;
  replied: boolean;
  interested: boolean;
  negative: boolean;
  meeting: boolean;
};

const IMPORT_REASON = "Imported by the user from ";
// The text stopEnrollmentsForAgentLeads and the tick write (data.ts,
// automation.ts), matched the way reply-automation-policy.ts matches it.
const AGENT_DELETED_ERROR = /agent that sourced this lead was deleted/i;

// The values leadFeatures writes in outreach-events.ts, except that a lead with
// no signal is "none" here and shows under its agent mode in Backfeed Data.
export function backfeedSignal(lead: Pick<Lead, "signalType" | "leadReason">): string {
  const reason = lead.leadReason || "";
  if (reason.startsWith(IMPORT_REASON)) return /csv/i.test(reason) ? "csv" : "linkedin_import";
  return lead.signalType ?? "none";
}

export function backfeedFit(lead: Pick<Lead, "fitScore" | "leadReason">): string {
  // Imports are stored with a fitScore of 100 that nobody scored.
  if ((lead.leadReason || "").startsWith(IMPORT_REASON)) return "none";
  return lead.fitScore >= 90 ? "strong" : "good";
}

export function backfeedPath(
  senderId: string,
  campaignId: string,
  lead: Pick<Lead, "signalType" | "leadReason" | "fitScore">,
): string[] {
  return [senderId, backfeedSignal(lead), campaignId, backfeedFit(lead)];
}

// Whether an invite was accepted, or null when nobody was watching for the
// answer. A null must stay out of the counts: calling it a failure would mark
// down the kinds of leads whose outreach happened to be stopped.
export function inviteAccepted(
  enrollment: Pick<
    CampaignEnrollment,
    "status" | "lastError" | "connectionSentAt" | "inviteExpired" | "updatedAt"
  >,
  leadOutreachStatus: string | undefined,
): boolean | null {
  if (!enrollment.connectionSentAt) return null;
  // The owner messaged this lead by hand, which LinkedIn only allows between
  // connections. That takeover wrote "stopped" on the lead and the enrollment
  // (see takeover-counts.ts), so the error text is all that still proves it.
  if (enrollment.lastError === OWNER_MESSAGED_OUTREACH_ERROR) return true;
  const watchedMs = Date.parse(enrollment.updatedAt) - Date.parse(enrollment.connectionSentAt);
  // The user stopped the lead, or deleted its agent, before the give-up date.
  // Such a stop hits a whole group of invites at once and nobody watches the
  // unanswered ones afterwards. The ones that had accepted by then must go too,
  // or the group would be counted as its accepts alone.
  if (
    enrollment.status === "stopped" &&
    watchedMs < BACKFEED_MATURE_DAYS * DAY_MS &&
    (enrollment.lastError === USER_STOPPED_OUTREACH_ERROR ||
      AGENT_DELETED_ERROR.test(enrollment.lastError || ""))
  ) {
    return null;
  }
  // Either record can be the one that remembers the accept. currentStepIndex is
  // not evidence: editing a sequence has moved it for leads nobody contacted.
  const stage = Math.max(
    enrollmentProgressStage(enrollment.status, enrollment.connectionSentAt),
    leadStage(leadOutreachStatus),
  );
  if (stage >= STAGE_ACCEPTED) return true;
  // The acceptance sweep watches these two states, but only while the sender
  // is connected. backfeedInvites drops the invites nobody was watching.
  if (enrollment.status === "connection_sent" || enrollment.inviteExpired === true) return false;
  // Give-ups from before inviteExpired existed are stored like any other stop.
  // What tells them apart is that the invite was watched for the whole give-up
  // period first. Leaving them out made a month of invites look 100% accepted.
  if (watchedMs >= BACKFEED_MATURE_DAYS * DAY_MS) return false;
  // Stopped or failed sooner than that: it could have been accepted since
  // without anyone seeing.
  return null;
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
        "messages" | "replyIntent" | "replyIntentConfidence" | "replyIntentAt" | "meetingBookedAt"
      >
    | undefined,
) {
  const lastInboundAt = conversation?.messages?.findLast(
    (message) => message.direction === "inbound",
  )?.createdAt;
  if (!conversation || !lastInboundAt) {
    return { replied: false, interested: false, negative: false, meeting: false };
  }
  // Only the newest label is stored. One older than the newest reply describes
  // an earlier message, so that reply counts as a reply with no label.
  const current = Boolean(conversation.replyIntentAt && conversation.replyIntentAt >= lastInboundAt);
  const intent = current ? conversation.replyIntent : undefined;
  const confidence = conversation.replyIntentConfidence;
  const meeting = Boolean(conversation.meetingBookedAt) || isMeetingBooked(intent, confidence);
  return {
    replied: true,
    interested: meeting || isHotReply(intent, confidence),
    negative: intent === "negative",
    meeting,
  };
}

// Which half of the comparison an enrollment is in, from its id, so nothing
// has to be stored and every reader agrees. Control leads keep the order they
// have today and are never ranked, so the two halves never compete for the same
// leads and their results can be compared.
export function backfeedArm(enrollmentId: string): "control" | "treated" {
  const text = `backfeed:${enrollmentId}`;
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  // Not the lowest bit: multiplying by an odd number keeps it, so it is only
  // the parity of the characters, the same bit abVariantFor reads. The arm
  // would then be the A/B side over again.
  return ((hash >>> 16) & 1) === 0 ? "control" : "treated";
}

type Counts = { n: number; accepted: number; interested: number; negative: number };

export type BackfeedModel = { nodes: Map<string, Counts>; depth: number };

const pathKey = (path: string[], length: number) => path.slice(0, length).join("\u001f");

// Counts per kind at every level, so each kind can fall back on the one above.
export function buildBackfeedModel(
  invites: BackfeedInvite[],
  depth: number = BACKFEED_LEVELS.length,
): BackfeedModel {
  const nodes = new Map<string, Counts>();
  for (const invite of invites) {
    for (let length = 0; length <= Math.min(depth, invite.path.length); length += 1) {
      const key = pathKey(invite.path, length);
      const counts = nodes.get(key) ?? { n: 0, accepted: 0, interested: 0, negative: 0 };
      counts.n += 1;
      if (invite.accepted) counts.accepted += 1;
      if (invite.interested) counts.interested += 1;
      if (invite.negative) counts.negative += 1;
      nodes.set(key, counts);
    }
  }
  return { nodes, depth };
}

// hits is the weight of that outcome behind the estimate: the kind's own count
// plus what it borrows from the level above.
export type BackfeedEstimate = { mean: number; variance: number; n: number; hits: number };

function betaVariance(alpha: number, beta: number) {
  const total = alpha + beta;
  return (alpha * beta) / (total * total * (total + 1));
}

// The rate Backfeed expects for a kind, and how unsure it is. Each level pulls
// its own count toward the level above: a kind with no invites gets exactly its
// parent's rate with a wide spread, and a kind with many gets close to its own.
export function backfeedEstimate(
  model: BackfeedModel,
  path: string[],
  outcome: BackfeedOutcome = "accepted",
): BackfeedEstimate {
  const root = model.nodes.get("") ?? { n: 0, accepted: 0, interested: 0, negative: 0 };
  // Only someone who accepted can write back, so a negative reply is measured
  // against accepted invites. Against all invites, the kind that accepts most
  // would always look like the one that complains most.
  const trials = (counts: Counts) =>
    outcome === "negative" ? Math.max(counts.accepted, counts.negative) : counts.n;
  let alpha = root[outcome] + ROOT_STRENGTH * ROOT_RATE[outcome];
  let beta = trials(root) - root[outcome] + ROOT_STRENGTH * (1 - ROOT_RATE[outcome]);
  let mean = alpha / (alpha + beta);
  let variance = betaVariance(alpha, beta);
  let n = root.n;
  for (let level = 1; level <= Math.min(model.depth, path.length); level += 1) {
    const counts = model.nodes.get(pathKey(path, level));
    const strength = LEVEL_STRENGTH[level - 1] ?? LEVEL_STRENGTH[LEVEL_STRENGTH.length - 1];
    n = counts ? trials(counts) : 0;
    const hits = counts?.[outcome] ?? 0;
    alpha = hits + strength * mean;
    beta = n - hits + strength * (1 - mean);
    // The parent's own doubt comes along in proportion to how much this level
    // leans on it.
    const lean = strength / (n + strength);
    variance = betaVariance(alpha, beta) + lean * lean * variance;
    mean = alpha / (alpha + beta);
  }
  return { mean, variance, n, hits: alpha };
}

// Abramowitz and Stegun 7.1.26, good to about 1e-7.
function normalCdf(z: number) {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly =
    t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

// How likely the first rate is truly higher than the second. Two kinds that
// share a parent share part of their error, which this ignores. That pulls the
// answer toward 0.5: cautious for a trade, lenient for a guard.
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
  // False for a row that must keep its slot: parked, failed, mid-send, or one
  // the tick will stop when it comes due.
  movable: boolean;
  // The latest slot this row may be moved back to (BACKFEED_MAX_DELAY_DAYS
  // after the slot it held before Backfeed first moved it). Unset: no limit.
  latestAt?: number;
};

export type BackfeedMove = {
  promoteId: string;
  demoteId: string;
  // The slot the promoted lead takes, and the one the other lead gets back.
  nearSlotAt: number;
  farSlotAt: number;
  promotePath: string[];
  demotePath: string[];
  promoteRate: number;
  demoteRate: number;
  confidence: number;
};

// True when the back-test's low end says the scores beat a coin flip.
export function backfeedProven(aucLow: number | null) {
  return aucLow !== null && aucLow > 0.5;
}

// Which waiting leads trade invite slots today. It only ever pairs two leads
// of the same sender, so the set of slots, and with it the daily cap and the
// spacing between sends, is the same before and after. The weakest holder is
// paired first with the best waiting lead, which can leave a valid trade
// unmade but never makes an unsure one.
export function planBackfeedMoves(input: {
  waiting: BackfeedWaiting[];
  model: BackfeedModel;
  // The low end of this workspace's own back-test (backtestBackfeed aucLow).
  // Being sure about one pair of kinds is not enough: with dozens of kinds a
  // few pairs pass by luck. Nothing moves unless the scores as a whole have
  // told accepted invites from unanswered ones here.
  provenLow: number | null;
  nowMs: number;
  // How many of a sender's next invites are up for trade: the ones that go out
  // before the next daily run, plus a day of margin (two days of the invite
  // cap). Counted by place in line, not by the clock, because a queue that was
  // paused and woken can hold hundreds of rows planned for the same hour.
  nearPerSender: number;
  // Whether this lead may be sent at that time (its campaign's send window in
  // its own time zone). Both leads of a swap must pass for the slot they get.
  canTake?: (row: BackfeedWaiting, slotAt: number) => boolean;
}): BackfeedMove[] {
  const { model, nowMs } = input;
  if (!backfeedProven(input.provenLow)) return [];
  const canTake = input.canTake ?? (() => true);
  const estimates = new Map<string, BackfeedEstimate>();
  const estimate = (path: string[], outcome: BackfeedOutcome) => {
    const key = `${outcome}\u001f${pathKey(path, path.length)}`;
    let value = estimates.get(key);
    if (!value) {
      value = backfeedEstimate(model, path, outcome);
      estimates.set(key, value);
    }
    return value;
  };
  const rate = (row: BackfeedWaiting) => estimate(row.path, "accepted").mean;
  const depth = Math.min(model.depth, BACKFEED_LEVELS.length);
  // Answered invites of each kind at the level where the two paths part.
  const triedBoth = (first: string[], second: string[]) => {
    let length = 1;
    while (length < depth && first[length - 1] === second[length - 1]) length += 1;
    const tried = (path: string[]) => model.nodes.get(pathKey(path, length))?.n ?? 0;
    return tried(first) >= BACKFEED_MIN_INVITES && tried(second) >= BACKFEED_MIN_INVITES;
  };

  const bySender = new Map<string, BackfeedWaiting[]>();
  for (const row of input.waiting) {
    const list = bySender.get(row.senderId) ?? [];
    list.push(row);
    bySender.set(row.senderId, list);
  }
  const tradable = (row: BackfeedWaiting) =>
    row.movable && backfeedArm(row.id) === "treated" && row.slotAt > nowMs + DUE_MARGIN_MS;

  const moves: BackfeedMove[] = [];
  for (const rows of bySender.values()) {
    // Every row holds a place in line, including the ones that cannot trade.
    const line = [...rows].sort((a, b) => a.slotAt - b.slotAt || a.id.localeCompare(b.id));
    // Weakest holder first, so the best waiting lead replaces the worst one.
    const near = line
      .slice(0, input.nearPerSender)
      .filter(tradable)
      .sort((a, b) => rate(a) - rate(b) || b.slotAt - a.slotAt || a.id.localeCompare(b.id));
    const far = line
      .slice(input.nearPerSender)
      .filter(tradable)
      .sort((a, b) => rate(b) - rate(a) || a.slotAt - b.slotAt || a.id.localeCompare(b.id));
    const used = new Set<string>();
    for (const holder of near) {
      const holderAccept = estimate(holder.path, "accepted");
      for (const candidate of far) {
        if (used.has(candidate.id)) continue;
        // Sorted best first: once a candidate is no better, none after it is.
        if (rate(candidate) <= holderAccept.mean) break;
        // Two rows planned for the same instant: trading them changes nothing.
        if (candidate.slotAt === holder.slotAt) continue;
        if (holder.latestAt !== undefined && candidate.slotAt > holder.latestAt) continue;
        const confidence = probabilityHigher(estimate(candidate.path, "accepted"), holderAccept);
        if (confidence < BACKFEED_CONFIDENCE) continue;
        if (!triedBoth(candidate.path, holder.path)) continue;
        const holderInterested = estimate(holder.path, "interested");
        const candidateNegative = estimate(candidate.path, "negative");
        const fewerInterested = probabilityHigher(
          holderInterested,
          estimate(candidate.path, "interested"),
        );
        const moreNegative = probabilityHigher(candidateNegative, estimate(holder.path, "negative"));
        if (
          (holderInterested.hits >= GUARD_MIN_REPLIES && fewerInterested >= BACKFEED_GUARD) ||
          (candidateNegative.hits >= GUARD_MIN_REPLIES && moreNegative >= BACKFEED_GUARD)
        ) {
          continue;
        }
        if (!canTake(candidate, holder.slotAt) || !canTake(holder, candidate.slotAt)) continue;
        used.add(candidate.id);
        moves.push({
          promoteId: candidate.id,
          demoteId: holder.id,
          nearSlotAt: holder.slotAt,
          farSlotAt: candidate.slotAt,
          promotePath: candidate.path,
          demotePath: holder.path,
          promoteRate: rate(candidate),
          demoteRate: holderAccept.mean,
          confidence,
        });
        break;
      }
    }
  }
  return moves;
}

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Scored = { score: number; accepted: boolean };

// Of all pairs with one accepted and one unanswered invite, how often the
// accepted one had the higher score. Equal scores count half.
function pairTally(group: Scored[]) {
  const sorted = [...group].sort((a, b) => a.score - b.score);
  let concordant = 0;
  let misses = 0;
  let index = 0;
  while (index < sorted.length) {
    let end = index;
    let tiedHits = 0;
    let tiedMisses = 0;
    while (end < sorted.length && sorted[end].score === sorted[index].score) {
      if (sorted[end].accepted) tiedHits += 1;
      else tiedMisses += 1;
      end += 1;
    }
    concordant += tiedHits * (misses + tiedMisses / 2);
    misses += tiedMisses;
    index = end;
  }
  const hits = sorted.length - misses;
  return { concordant, pairs: hits * misses };
}

// The acceptance of the better-scored half. A tie across the cut contributes
// its average, so the order rows happened to arrive in cannot tilt it.
function topHalf(group: Scored[]) {
  const size = Math.floor(group.length / 2);
  const sorted = [...group].sort((a, b) => b.score - a.score);
  let taken = 0;
  let accepted = 0;
  let index = 0;
  while (index < sorted.length && taken < size) {
    let end = index;
    let hits = 0;
    while (end < sorted.length && sorted[end].score === sorted[index].score) {
      if (sorted[end].accepted) hits += 1;
      end += 1;
    }
    const take = Math.min(end - index, size - taken);
    accepted += (hits / (end - index)) * take;
    taken += take;
    index = end;
  }
  return { size, accepted };
}

export type BackfeedBacktest = {
  // Invites that were scored, and the weeks they came from.
  tested: number;
  weeks: number;
  // Sender-weeks that were scored. The range needs 8 of them.
  groups: number;
  // 0.5 is a coin flip. Null when no pair could be compared.
  auc: number | null;
  aucLow: number | null;
  aucHigh: number | null;
  pairs: number;
  // Acceptance of the better-scored half against everyone in the same groups.
  topRate: number | null;
  allRate: number | null;
  topCount: number;
};

// Would the scores have told accepted invites from unanswered ones? For each
// past week the model learns only from invites that had matured before that
// week began, then scores that week's invites. Invites are compared only with
// others from the same sender and week, because that is the only choice
// Backfeed ever makes: which of one sender's waiting leads goes first.
export function backtestBackfeed(
  invites: BackfeedInvite[],
  options: { depth?: number; minTrain?: number } = {},
): BackfeedBacktest {
  const minTrain = options.minTrain ?? 100;
  const sorted = [...invites].sort((a, b) => a.sentAt - b.sentAt);
  const groups = new Map<string, Scored[]>();
  const weeks = new Set<number>();
  let tested = 0;
  if (sorted.length) {
    const start = sorted[0].sentAt;
    const lastWeek = Math.floor((sorted[sorted.length - 1].sentAt - start) / WEEK_MS);
    for (let week = 0; week <= lastWeek; week += 1) {
      const weekStart = start + week * WEEK_MS;
      const training = sorted.filter(
        (invite) => invite.sentAt <= weekStart - BACKFEED_MATURE_DAYS * DAY_MS,
      );
      if (training.length < minTrain) continue;
      const model = buildBackfeedModel(training, options.depth);
      for (const invite of sorted) {
        if (invite.sentAt < weekStart || invite.sentAt >= weekStart + WEEK_MS) continue;
        const key = `${invite.path[0]}\u001f${week}`;
        const list = groups.get(key) ?? [];
        list.push({ score: backfeedEstimate(model, invite.path).mean, accepted: invite.accepted });
        groups.set(key, list);
        weeks.add(week);
        tested += 1;
      }
    }
  }

  const tallies = [...groups.values()].map((group) => ({
    ...pairTally(group),
    top: topHalf(group),
    all: group.filter((row) => row.accepted).length,
    size: group.length,
  }));
  const aucOf = (list: typeof tallies) => {
    const pairs = list.reduce((sum, item) => sum + item.pairs, 0);
    return pairs ? list.reduce((sum, item) => sum + item.concordant, 0) / pairs : null;
  };
  // Weeks with only hits or only misses cannot tell two scores apart.
  const comparable = tallies.filter((item) => item.pairs > 0);
  const distinctPairs = comparable.reduce((sum, item) => sum + Math.min(item.all, item.size - item.all), 0);
  // Resample whole sender-weeks: invites inside one share their week's luck.
  const random = mulberry32(20261223);
  const resampled: number[] = [];
  // With fewer than 8 the range is far too narrow: it misses the true value
  // in a quarter to a half of simulated histories.
  for (let round = 0; round < 500 && comparable.length >= 8 && distinctPairs >= MIN_DISTINCT_PAIRS; round += 1) {
    const sample = comparable.map(() => comparable[Math.floor(random() * comparable.length)]);
    const value = aucOf(sample);
    if (value !== null) resampled.push(value);
  }
  resampled.sort((a, b) => a - b);
  const split = tallies.filter((item) => item.top.size > 0);
  const topCount = split.reduce((sum, item) => sum + item.top.size, 0);
  const allCount = split.reduce((sum, item) => sum + item.size, 0);
  return {
    tested,
    weeks: weeks.size,
    groups: tallies.length,
    auc: aucOf(tallies),
    aucLow: resampled.length ? resampled[Math.floor(resampled.length * 0.025)] : null,
    aucHigh: resampled.length ? resampled[Math.floor(resampled.length * 0.975)] : null,
    pairs: tallies.reduce((sum, item) => sum + item.pairs, 0),
    topRate: topCount ? split.reduce((sum, item) => sum + item.top.accepted, 0) / topCount : null,
    allRate: allCount ? split.reduce((sum, item) => sum + item.all, 0) / allCount : null,
    topCount,
  };
}

export type BackfeedHistoryRow = Pick<
  CampaignEnrollment,
  "id" | "leadId" | "campaignId" | "status" | "lastError" | "connectionSentAt" | "inviteExpired" | "updatedAt"
> & {
  // The LinkedIn account the tick would use for this row, resolved the way the
  // tick resolves it. Two stored account ids of one person are one sender.
  senderId: string;
};

type HistoryLead = Pick<Lead, "outreachStatus" | "signalType" | "leadReason" | "fitScore" | "sourceAgentId">;
type HistoryThread = Parameters<typeof replyFacts>[0];

export type BackfeedLeftOut = {
  // No one knows the answer: stopped or failed before the give-up date.
  unknown: number;
  // A second invite to the same person would count one answer twice.
  duplicate: number;
  missingLead: number;
  // Sent on a line (sender, campaign and source agent) whose invites stopped
  // being watched.
  unwatched: number;
};

// The answered invites Backfeed learns from: sent inside the history window and
// old enough to have an answer.
export function backfeedInvites(input: {
  rows: BackfeedHistoryRow[];
  leads: Map<string, HistoryLead>;
  // Reply threads by lead id. Needed for every accepted invite: the status
  // fields can forget a reply, the thread cannot.
  threads: Map<string, HistoryThread>;
  nowMs: number;
}): { invites: BackfeedInvite[]; leftOut: BackfeedLeftOut } {
  const oldest = input.nowMs - BACKFEED_HISTORY_DAYS * DAY_MS;
  const newest = input.nowMs - BACKFEED_MATURE_DAYS * DAY_MS;
  const leftOut: BackfeedLeftOut = { unknown: 0, duplicate: 0, missingLead: 0, unwatched: 0 };
  const sent = input.rows
    .map((row) => ({ row, sentAt: Date.parse(row.connectionSentAt || "") }))
    .filter(({ sentAt }) => sentAt >= oldest && sentAt <= newest)
    .sort((a, b) => a.sentAt - b.sentAt || a.row.id.localeCompare(b.row.id));

  const seenLeads = new Set<string>();
  const counted: Array<{ invite: BackfeedInvite; line: string; pending: boolean; givenUp: boolean }> = [];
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
    const accepted = inviteAccepted(row, lead.outreachStatus);
    if (accepted === null) {
      leftOut.unknown += 1;
      continue;
    }
    seenLeads.add(row.leadId);
    const facts = replyFacts(input.threads.get(row.leadId));
    counted.push({
      invite: {
        id: row.id,
        leadId: row.leadId,
        sentAt,
        path: backfeedPath(row.senderId, row.campaignId, lead),
        accepted,
        replied: facts.replied || inviteReplied(row, lead.outreachStatus),
        interested: facts.interested,
        negative: facts.negative,
        meeting: facts.meeting,
      },
      line: `${row.senderId}\u001f${row.campaignId}\u001f${lead.sourceAgentId ?? ""}`,
      pending: !accepted && row.status === "connection_sent",
      givenUp: !accepted && row.inviteExpired === true,
    });
  }

  // An invite this old that is still pending was never given up on, which the
  // tick does on day 21 for every invite it watches. So nobody was watching:
  // the sender lost its account, or the campaign or the agent that found the
  // lead was paused. From the first such invite on, that line's answers are
  // unknown. All of them go, accepted or not: dropping only the unanswered
  // ones would leave a period that looks fully accepted.
  //
  // A line is a sender, a campaign and a source agent, because the tick can
  // stop watching each of those on its own: it defers a paused agent's sent
  // invites every day and never gives up on them, while another agent on the
  // same campaign is given up on as usual.
  //
  // One pending invite alone does not prove that. The tick cannot give up on a
  // lead whose profile it can no longer read, and that one row stays pending
  // for good. A later invite of the same line that the tick did give up on
  // (inviteExpired) shows it was still watching, so a pending invite sent
  // before it is only unknown itself.
  const watchedUntil = new Map<string, number>();
  for (const { invite, line, givenUp } of counted) {
    if (givenUp) watchedUntil.set(line, invite.sentAt);
  }
  const unwatchedFrom = new Map<string, number>();
  for (const { invite, line, pending } of counted) {
    if (pending && !unwatchedFrom.has(line) && invite.sentAt > (watchedUntil.get(line) ?? -Infinity)) {
      unwatchedFrom.set(line, invite.sentAt);
    }
  }
  const invites: BackfeedInvite[] = [];
  for (const { invite, line, pending } of counted) {
    const from = unwatchedFrom.get(line);
    if (from !== undefined && invite.sentAt >= from) leftOut.unwatched += 1;
    else if (pending) leftOut.unknown += 1;
    else invites.push(invite);
  }
  return { invites, leftOut };
}

// Why a waiting invite has to keep its slot, or "" when it may trade. A row
// the tick will stop or park when it comes due must not be moved ahead: the
// slot would go out empty and the lead it displaced would wait for nothing.
// The checks follow runEnrollment in automation.ts, in its order.
export function backfeedHeldReason(input: {
  enrollment: Pick<CampaignEnrollment, "pendingAction" | "inviteCooldownParkedAt" | "lastError">;
  campaign: Pick<Campaign, "groupId">;
  lead:
    | Pick<Lead, "outreachStatus" | "groupIds" | "sourceAgentId" | "name" | "linkedInUrl" | "company" | "location">
    | undefined;
  agents: Map<string, Pick<Agent, "status" | "leadsOnly">>;
  exclusions: ExclusionKeys;
  senderUsable: boolean;
  // The sender's invite breaker is on: its rows get parked as they come due.
  senderCoolingDown: boolean;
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
  // A failed row's time is a retry date, not a planned slot. The one text that
  // is not about the lead stays on healthy rows after a reconnect, and a row
  // that still waits on it is never more than an hour out (DUE_MARGIN_MS).
  if (enrollment.lastError && enrollment.lastError !== MISSING_ACCOUNT_ERROR) return "failed";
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
  // How likely the half Backfeed ranks accepts more than the half it leaves
  // alone. Null until both halves have BACKFEED_ARM_MIN_INVITES.
  sure: number | null;
  // Set when the ranked half is clearly doing worse on that outcome.
  worse: "" | BackfeedOutcome;
};

export function plainRate(hits: number, trials: number): BackfeedEstimate {
  return {
    mean: (hits + 1) / (trials + 2),
    variance: betaVariance(hits + 1, trials - hits + 1),
    n: trials,
    hits,
  };
}

// Is ranking doing harm? Compares answered invites sent since Backfeed began
// acting, by half. The halves are split at random and never trade leads, so a
// difference between them is Backfeed's doing or luck, nothing else. It cannot
// show how much ranking helps: a trade changes when a lead is invited, not
// whether, so over months both halves hold the same leads.
export function compareBackfeedArms(invites: BackfeedInvite[], sinceMs: number): BackfeedArms {
  const empty = (): BackfeedArmCounts => ({ invites: 0, accepted: 0, interested: 0, negative: 0 });
  const arms = { treated: empty(), control: empty() };
  for (const invite of invites) {
    if (invite.sentAt < sinceMs) continue;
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
  // Interested replies are measured per invite, and each half has at least
  // BACKFEED_ARM_MIN_INVITES, so this level already takes a dozen replies.
  // Negative ones are measured per accepted invite, which can be a handful:
  // four accepts that all complained would pass, so those need the minimum.
  const worse: BackfeedArms["worse"] =
    1 - sure >= BACKFEED_PAUSE_CONFIDENCE
      ? "accepted"
      : probabilityHigher(
            plainRate(control.interested, control.invites),
            plainRate(treated.interested, treated.invites),
          ) >= BACKFEED_PAUSE_CONFIDENCE
        ? "interested"
        : treated.negative >= GUARD_MIN_REPLIES &&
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
// out of a slot later than both its old slot and BACKFEED_MAX_DELAY_DAYS after
// the slot it first held (firstSlot). Its own old slot is always allowed, so a
// row the tick had re-planned past that limit can still be put back.
export function planBackfeedRestore(
  rows: Array<{ id: string; sender: string; slot: string; from: string; firstSlot?: string }>,
  canTake: (id: string, slot: string) => boolean = () => true,
): Array<{ id: string; slot: string }> {
  const tooLate = (row: (typeof rows)[number], slot: string) => {
    const firstAt = Date.parse(row.firstSlot ?? "");
    if (!Number.isFinite(firstAt)) return false;
    return Date.parse(slot) > Math.max(Date.parse(row.from), firstAt + BACKFEED_MAX_DELAY_DAYS * DAY_MS);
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

// acting: it trades slots. watching: it learns and moves nothing, because the
// scores are not proven here yet, or not for long enough. paused: it stopped
// itself, because the half it ranked did clearly worse than the half it left
// alone, and it stays stopped until the owner switches Backfeed off and on.
export type BackfeedMode = "off" | "watching" | "acting" | "paused";

export type BackfeedReason =
  | "switched_off"
  | "not_enough_history"
  | "scores_not_proven"
  // Proven today, but not yet on BACKFEED_PROVEN_DAYS runs in a row.
  | "proving"
  | "proven"
  | "worse_accepted"
  | "worse_interested"
  | "worse_negative";

export type MessagePreference = {
  key: string;
  since: string;
  short?: boolean;
  question?: boolean;
  hour?: number;
  stopped?: boolean;
};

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
  // Message evidence is independent of whether invite scores are proven.
  messagePreferences?: MessagePreference[];
  messageError?: string;
  // When it first traded slots in the stretch it is in. The two halves are
  // compared on invites sent from here. Cleared once Backfeed is back to
  // watching and no invite it moved still waits.
  actingSince?: string;
  // Daily runs in a row, the last one included, on which the scores were proven.
  provenDays?: number;
  // Moved rows an undo could not write yet.
  restoreLeft?: number;
  restoreRetryAt?: string;
  counted: number;
  accepted: number;
  auc: number | null;
  aucLow: number | null;
  aucHigh: number | null;
  waiting: number;
  movedLastRun: number;
  movedTotal: number;
  arms: BackfeedArms | null;
  updatedAt: string;
};

// What Backfeed should do today, from the back-test, the two halves and how
// many daily runs in a row, today's included, the scores have been proven.
export function decideBackfeedMode(
  backtest: Pick<BackfeedBacktest, "aucLow">,
  arms: BackfeedArms | null,
  provenDays: number,
): { mode: BackfeedMode; reason: BackfeedReason } {
  if (arms?.worse) return { mode: "paused", reason: `worse_${arms.worse}` };
  if (backtest.aucLow === null) return { mode: "watching", reason: "not_enough_history" };
  if (!backfeedProven(backtest.aucLow)) return { mode: "watching", reason: "scores_not_proven" };
  if (provenDays < BACKFEED_PROVEN_DAYS) return { mode: "watching", reason: "proving" };
  return { mode: "acting", reason: "proven" };
}
