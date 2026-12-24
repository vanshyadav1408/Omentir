import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { buildExclusionKeys, companyExclusionKey } from "../exclusions";
import {
  BACKFEED_MAX_DELAY_DAYS,
  BACKFEED_PROVEN_DAYS,
  MISSING_ACCOUNT_ERROR,
  backfeedArm,
  backfeedEstimate,
  backfeedFit,
  backfeedHeldReason,
  backfeedInvites,
  backfeedPath,
  backfeedSignal,
  backtestBackfeed,
  buildBackfeedModel,
  compareBackfeedArms,
  decideBackfeedMode,
  inviteAccepted,
  inviteReplied,
  planBackfeedMoves,
  planBackfeedRestore,
  probabilityHigher,
  replyFacts,
  type BackfeedHistoryRow,
  type BackfeedInvite,
  type BackfeedWaiting,
} from "./backfeed";
import { abVariantFor } from "./outreach-rules";
import { OWNER_MESSAGED_OUTREACH_ERROR, USER_STOPPED_OUTREACH_ERROR } from "./reply-automation-policy";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-23T09:00:00.000Z");

// A back-test low end that says the scores are proven in this workspace.
const PROVEN = 0.55;

// `count` invites of one kind, the first `hits` of them accepted.
function invites(
  path: string[],
  count: number,
  hits: number,
  extra: Partial<BackfeedInvite> = {},
  tag = "",
): BackfeedInvite[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `${tag}${path.join("-")}-${index}`,
    leadId: `${tag}${path.join("-")}-${index}`,
    sentAt: NOW - 40 * DAY,
    path,
    accepted: index < hits,
    replied: false,
    interested: false,
    negative: false,
    meeting: false,
    ...extra,
  }));
}

// Ids that land in the half Backfeed may rank, or in the half it must not.
function idsInArm(arm: "control" | "treated", count: number, prefix: string) {
  const ids: string[] = [];
  for (let index = 0; ids.length < count; index += 1) {
    // A broken split must fail the test, not hang it.
    if (index >= 10_000) throw new Error(`backfeedArm never returned ${arm}`);
    const id = `${prefix}-${index}`;
    if (backfeedArm(id) === arm) ids.push(id);
  }
  return ids;
}

describe("inviteAccepted", () => {
  // Last touched five days after the invite went out.
  const sent = { connectionSentAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-06T10:00:00.000Z" };

  test("a lead the owner messaged by hand counts as accepted, or the customer's best leads would mark their own kind down", () => {
    // The takeover wrote "stopped" on both records, erasing the acceptance.
    expect(
      inviteAccepted({ ...sent, status: "stopped", lastError: OWNER_MESSAGED_OUTREACH_ERROR }, "stopped"),
    ).toBe(true);
  });

  test("the lead record remembers an accept after the enrollment collapsed to stopped", () => {
    expect(inviteAccepted({ ...sent, status: "stopped" }, "messaged")).toBe(true);
  });

  test("an invite still pending, or given up on, is a real no", () => {
    expect(inviteAccepted({ ...sent, status: "connection_sent" }, "invited")).toBe(false);
    expect(inviteAccepted({ ...sent, status: "stopped", inviteExpired: true }, "invited")).toBe(false);
  });

  test("an invite stopped a few days in is unknown, not a no: nobody checked it again", () => {
    expect(inviteAccepted({ ...sent, status: "stopped" }, "stopped")).toBeNull();
    expect(inviteAccepted({ ...sent, status: "error", lastError: "Recipient unreachable" }, "invited")).toBeNull();
  });

  test("a give-up from before the expired flag existed is a no, or an old month looks like everyone accepted", () => {
    // Stored as a plain stop, 21 days after the invite, with the lead still
    // "invited". A real workspace had 381 of these in 100 days of history.
    const gaveUp = { ...sent, status: "stopped" as const, updatedAt: "2026-11-22T10:00:01.000Z" };
    expect(inviteAccepted(gaveUp, "invited")).toBe(false);
  });

  test("a stop one second short of the give-up date is still unknown: only a full watch makes a no", () => {
    const early = { ...sent, status: "stopped" as const, updatedAt: "2026-11-22T09:59:59.000Z" };
    expect(inviteAccepted(early, "invited")).toBeNull();
  });

  test("an accept the enrollment alone remembers still counts", () => {
    expect(inviteAccepted({ ...sent, status: "connected" }, "invited")).toBe(true);
    expect(inviteAccepted({ ...sent, status: "message_sent" }, "invited")).toBe(true);
  });

  test("a lead who was never invited is not an invite, even an existing connection or a takeover", () => {
    const never = { updatedAt: "2026-11-06T10:00:00.000Z" };
    expect(inviteAccepted({ ...never, status: "queued" }, "new")).toBeNull();
    // existingConnectionPatch writes "connected" with no invite sent.
    expect(inviteAccepted({ ...never, status: "connected" }, "connected")).toBeNull();
    expect(
      inviteAccepted({ ...never, status: "stopped", lastError: OWNER_MESSAGED_OUTREACH_ERROR }, "stopped"),
    ).toBeNull();
  });

  test("a group stopped early by the user or by deleting its agent is unknown as a whole, accepted leads included", () => {
    // Stopping a group leaves its unanswered invites unwatched. Keeping only
    // the ones that had accepted by then made a stopped group read as 100%.
    const agentDeleted = "The agent that sourced this lead was deleted; outreach stopped.";
    expect(
      inviteAccepted({ ...sent, status: "stopped", lastError: USER_STOPPED_OUTREACH_ERROR }, "connected"),
    ).toBeNull();
    expect(inviteAccepted({ ...sent, status: "stopped", lastError: agentDeleted }, "messaged")).toBeNull();
    // A stop that hits one lead for its own reasons says nothing about a group.
    expect(
      inviteAccepted(
        { ...sent, status: "stopped", lastError: "This person, their company or their country is blocked in Settings. Outreach stopped." },
        "connected",
      ),
    ).toBe(true);
  });

  test("a user stop after the full give-up period was watched to the end, so it counts like any other invite", () => {
    // Only an early stop leaves answers unknown. Dropping every stopped lead
    // would throw away most of an old campaign.
    const late = { ...sent, status: "stopped" as const, lastError: USER_STOPPED_OUTREACH_ERROR, updatedAt: "2026-11-23T10:00:00.000Z" };
    expect(inviteAccepted(late, "invited")).toBe(false);
    expect(inviteAccepted(late, "connected")).toBe(true);
  });

  test("the stop texts it matches are the ones the app writes", () => {
    const source = ["automation.ts", "data.ts"].map((file) => readFileSync(join(import.meta.dir, file), "utf8"));
    for (const text of source) {
      expect(text).toContain('lastError: "The agent that sourced this lead was deleted; outreach stopped."');
    }
    // The one error Backfeed lets a waiting row trade with (backfeedHeldReason).
    expect(source[0]).toContain(`lastError: "${MISSING_ACCOUNT_ERROR}"`);
  });
});

describe("inviteReplied", () => {
  const sent = { connectionSentAt: "2026-11-01T10:00:00.000Z" };

  test("either record can remember the reply, and an accept alone is not one", () => {
    expect(inviteReplied({ ...sent, status: "stopped" }, "replied")).toBe(true);
    expect(inviteReplied({ ...sent, status: "reply_received" }, "connected")).toBe(true);
    expect(inviteReplied({ ...sent, status: "message_sent" }, "messaged")).toBe(false);
  });
});

describe("replyFacts", () => {
  const inbound = { id: "m1", direction: "inbound" as const, senderName: "Lead", body: "ok", createdAt: "2026-12-10T10:00:00.000Z" };

  test("a label older than the newest reply describes an earlier message, so it is not used", () => {
    const facts = replyFacts({
      messages: [inbound],
      replyIntent: "hot",
      replyIntentConfidence: 0.9,
      replyIntentAt: "2026-12-01T10:00:00.000Z",
    });
    expect(facts).toEqual({ replied: true, interested: false, negative: false, meeting: false });
  });

  test("a booked meeting stays counted after a later reply changes the label", () => {
    const facts = replyFacts({
      messages: [inbound],
      replyIntent: "neutral",
      replyIntentAt: "2026-12-10T10:00:05.000Z",
      meetingBookedAt: "2026-12-05T10:00:00.000Z",
    });
    expect(facts.meeting).toBe(true);
    expect(facts.interested).toBe(true);
  });

  test("interest below the confidence the product acts on is not counted as interest", () => {
    const facts = replyFacts({
      messages: [inbound],
      replyIntent: "hot",
      replyIntentConfidence: 0.5,
      replyIntentAt: "2026-12-10T10:00:05.000Z",
    });
    expect(facts.interested).toBe(false);
  });

  const message = (id: string, direction: "inbound" | "outbound", createdAt: string) => ({
    id, direction, senderName: "x", body: "x", createdAt,
  });

  test("a current negative label is counted, a stale one is not: the guard on negative replies reads this", () => {
    const thread = { messages: [inbound], replyIntent: "negative" as const };
    expect(replyFacts({ ...thread, replyIntentAt: "2026-12-10T10:00:05.000Z" }).negative).toBe(true);
    expect(replyFacts({ ...thread, replyIntentAt: "2026-12-01T10:00:00.000Z" }).negative).toBe(false);
    expect(
      replyFacts({ messages: [inbound], replyIntent: "not_now", replyIntentAt: "2026-12-10T10:00:05.000Z" }).negative,
    ).toBe(false);
  });

  test("interest the product would act on is counted, and our own later message does not age the label", () => {
    const facts = replyFacts({
      messages: [inbound, message("m2", "outbound", "2026-12-11T10:00:00.000Z")],
      replyIntent: "hot",
      replyIntentConfidence: 0.9,
      replyIntentAt: "2026-12-10T10:00:05.000Z",
    });
    expect(facts.interested).toBe(true);
    expect(facts.meeting).toBe(false);
  });

  test("a label written between two replies describes the first one", () => {
    const facts = replyFacts({
      messages: [inbound, message("m2", "inbound", "2026-12-12T10:00:00.000Z")],
      replyIntent: "hot",
      replyIntentConfidence: 0.9,
      replyIntentAt: "2026-12-10T10:00:05.000Z",
    });
    expect(facts.interested).toBe(false);
  });

  test("a reply that books a meeting counts as a meeting before the booking is stamped", () => {
    const facts = replyFacts({
      messages: [inbound],
      replyIntent: "meeting_booked",
      replyIntentConfidence: 0.9,
      replyIntentAt: "2026-12-10T10:00:05.000Z",
    });
    expect(facts.meeting).toBe(true);
    expect(facts.interested).toBe(true);
  });

  test("no inbound message means no reply, whatever the label says", () => {
    expect(replyFacts({ messages: [], replyIntent: "hot", replyIntentConfidence: 1 }).replied).toBe(false);
    expect(replyFacts(undefined).replied).toBe(false);
  });
});

describe("lead kind", () => {
  test("an import is its own kind: its stored fit of 100 was never scored", () => {
    const lead = { fitScore: 100, leadReason: "Imported by the user from a CSV file.", signalType: undefined };
    expect(backfeedFit(lead)).toBe("none");
    expect(backfeedSignal(lead)).toBe("csv");
  });

  test("a scored lead keeps its signal and fit level", () => {
    const lead = { fitScore: 75, leadReason: "Commented on a competitor post", signalType: "post_comment" as const };
    expect(backfeedPath("acc", "camp", lead)).toEqual(["acc", "post_comment", "camp", "good"]);
    expect(backfeedFit({ ...lead, fitScore: 100 })).toBe("strong");
  });
});

describe("backfeedArm", () => {
  const ids = Array.from({ length: 4000 }, (_, index) => `campaign${index % 7}-lead${index * 13}`);

  test("splits leads close to half and half, and the same lead always lands on the same side", () => {
    const control = ids.filter((id) => backfeedArm(id) === "control").length;
    expect(control).toBeGreaterThan(1800);
    expect(control).toBeLessThan(2200);
    // Pinned: a change to the split would move leads between the two halves
    // in the middle of a comparison.
    expect(backfeedArm("near-0")).toBe("treated");
    expect(backfeedArm("campaign1-lead13")).toBe("control");
  });

  test("is not the A/B side over again, or a message test and Backfeed would be measured on the same split", () => {
    // The lowest bit of this hash is only the parity of the characters, with
    // or without a salt, and abVariantFor reads that bit.
    const controlOnA = ids.filter((id) => backfeedArm(id) === "control" && abVariantFor(id) === "A").length;
    const controlOnB = ids.filter((id) => backfeedArm(id) === "control" && abVariantFor(id) === "B").length;
    expect(controlOnA).toBeGreaterThan(700);
    expect(controlOnB).toBeGreaterThan(700);
  });
});

describe("backfeedEstimate", () => {
  const base = invites(["acc", "post_comment", "big"], 1000, 270);

  test("a kind with no history gets exactly its parent's rate", () => {
    const model = buildBackfeedModel(base);
    const parent = backfeedEstimate(model, ["acc", "post_comment"]);
    const unseen = backfeedEstimate(model, ["acc", "post_comment", "new-campaign"]);
    expect(unseen.mean).toBeCloseTo(parent.mean, 10);
    expect(unseen.n).toBe(0);
  });

  test("thin evidence moves the rate only part of the way", () => {
    // 15 of 30 accepted is 50% raw. With the parent near 27% weighing as much
    // as 30 invites, the estimate lands about halfway.
    const model = buildBackfeedModel([...base, ...invites(["acc", "post_comment", "small"], 30, 15)]);
    const estimate = backfeedEstimate(model, ["acc", "post_comment", "small"]);
    expect(estimate.mean).toBeGreaterThan(0.36);
    expect(estimate.mean).toBeLessThan(0.41);
  });

  test("plenty of evidence wins over the parent", () => {
    const model = buildBackfeedModel([...base, ...invites(["acc", "post_comment", "strong"], 600, 300)]);
    expect(backfeedEstimate(model, ["acc", "post_comment", "strong"]).mean).toBeGreaterThan(0.47);
  });

  test("a kind it has never seen is more uncertain than one it has seen a lot", () => {
    const model = buildBackfeedModel(base);
    const seen = backfeedEstimate(model, ["acc", "post_comment", "big"]);
    const unseen = backfeedEstimate(model, ["acc", "post_comment", "new-campaign"]);
    expect(unseen.variance).toBeGreaterThan(seen.variance * 4);
  });

  test("a kind that leans half on its parent carries half the parent's doubt, so a quarter of its variance", () => {
    // 30 invites against a parent that weighs as much as 30.
    const model = buildBackfeedModel([...base, ...invites(["acc", "post_comment", "small"], 30, 15)]);
    const parent = backfeedEstimate(model, ["acc", "post_comment"]);
    const small = backfeedEstimate(model, ["acc", "post_comment", "small"]);
    expect(small.variance).toBeCloseTo((small.mean * (1 - small.mean)) / 61 + parent.variance / 4, 10);
  });

  test("negative replies are measured against accepted invites, since only those can write back", () => {
    // Both kinds draw a complaint from 1 in 10 of the people who accept. Per
    // invite the kind that accepts five times as often would look five times
    // as bad, and the guard would punish it for being accepted.
    const model = buildBackfeedModel([
      ...invites(["acc", "post_comment", "popular"], 50, 50, { replied: true, negative: true }),
      ...invites(["acc", "post_comment", "popular"], 950, 450, {}, "rest-"),
      ...invites(["acc", "post_comment", "quiet"], 10, 10, { replied: true, negative: true }),
      ...invites(["acc", "post_comment", "quiet"], 990, 90, {}, "rest-"),
    ]);
    const popular = backfeedEstimate(model, ["acc", "post_comment", "popular"], "negative");
    const quiet = backfeedEstimate(model, ["acc", "post_comment", "quiet"], "negative");
    expect(popular.n).toBe(500);
    expect(Math.abs(popular.mean - quiet.mean)).toBeLessThan(0.01);
  });

  test("a workspace with no invites still returns a usable rate", () => {
    const estimate = backfeedEstimate(buildBackfeedModel([]), ["acc", "none", "camp", "good"]);
    expect(estimate.mean).toBeCloseTo(0.25, 5);
    expect(estimate.variance).toBeGreaterThan(0);
  });
});

describe("probabilityHigher", () => {
  test("the same kind against itself is a coin flip", () => {
    const model = buildBackfeedModel(invites(["acc", "post_comment", "a"], 200, 60));
    const estimate = backfeedEstimate(model, ["acc", "post_comment", "a"]);
    expect(probabilityHigher(estimate, estimate)).toBeCloseTo(0.5, 6);
  });

  test("a large gap on plenty of invites is near certain", () => {
    const model = buildBackfeedModel([
      ...invites(["acc", "post_comment", "a"], 400, 200),
      ...invites(["acc", "post_comment", "b"], 400, 60),
    ]);
    const a = backfeedEstimate(model, ["acc", "post_comment", "a"]);
    const b = backfeedEstimate(model, ["acc", "post_comment", "b"]);
    expect(probabilityHigher(a, b)).toBeGreaterThan(0.99);
    expect(probabilityHigher(b, a)).toBeLessThan(0.01);
  });

  test("the same gap on a handful of invites is not enough to act on", () => {
    // 5 of 10 against 2 of 10 looks like 50% against 20%, and is mostly luck.
    const model = buildBackfeedModel([
      ...invites(["acc", "post_comment", "a"], 10, 5),
      ...invites(["acc", "post_comment", "b"], 10, 2),
    ]);
    const a = backfeedEstimate(model, ["acc", "post_comment", "a"]);
    const b = backfeedEstimate(model, ["acc", "post_comment", "b"]);
    expect(probabilityHigher(a, b)).toBeLessThan(0.9);
  });
});

describe("planBackfeedMoves", () => {
  const good = ["acc", "post_comment", "good-campaign", "strong"];
  const weak = ["acc", "profile_search", "weak-campaign", "good"];
  const history = [...invites(good, 400, 200), ...invites(weak, 400, 60)];
  const model = buildBackfeedModel(history);
  const nearAt = (index: number) => NOW + (3 + index * 4) * HOUR;
  const farAt = (index: number) => NOW + (20 + index) * DAY;
  const rows = (arm: "control" | "treated", prefix: string, path: string[], at: (index: number) => number, count = 6) =>
    idsInArm(arm, count, prefix).map((id, index): BackfeedWaiting => ({
      id, senderId: "acc", slotAt: at(index), path, movable: true,
    }));

  // Weak leads hold the next two days of slots, good leads wait weeks out.
  const queue = (nearPath = weak, farPath = good) => [
    ...rows("treated", "near", nearPath, nearAt),
    ...rows("treated", "far", farPath, farAt),
  ];
  const plan = (waiting: BackfeedWaiting[], using = model, extra: Partial<Parameters<typeof planBackfeedMoves>[0]> = {}) =>
    planBackfeedMoves({ waiting, model: using, provenLow: PROVEN, nowMs: NOW, nearPerSender: 6, ...extra });

  test("gives the better lead the earlier slot and the other lead its later one, and only trades slots that already exist", () => {
    const waiting = queue();
    const slot = new Map(waiting.map((row) => [row.id, row.slotAt]));
    const moves = plan(waiting);
    expect(moves.length).toBe(6);
    const after = new Map(slot);
    for (const move of moves) {
      expect(move.promotePath).toEqual(good);
      expect(move.demotePath).toEqual(weak);
      expect(move.nearSlotAt).toBe(slot.get(move.demoteId)!);
      expect(move.farSlotAt).toBe(slot.get(move.promoteId)!);
      expect(move.nearSlotAt).toBeLessThan(move.farSlotAt);
      after.set(move.promoteId, move.nearSlotAt);
      after.set(move.demoteId, move.farSlotAt);
    }
    // Same slots before and after is what keeps the daily cap and spacing.
    const sorted = (values: Iterable<number>) => [...values].sort((a, b) => a - b);
    expect(sorted(after.values())).toEqual(sorted(slot.values()));
  });

  test("moves nobody when the scores did not beat a coin flip in this workspace", () => {
    // Sure about one pair is not enough. A workspace whose back-test read 48%
    // still had three pairs of kinds at 94% to 97%.
    expect(plan(queue(), model, { provenLow: null })).toEqual([]);
    expect(plan(queue(), model, { provenLow: 0.5 })).toEqual([]);
    expect(plan(queue(), model, { provenLow: 0.51 }).length).toBe(6);
  });

  test("leaves the queue alone when it has no evidence the other kind is better", () => {
    const unknownA = ["acc", "post_comment", "new-a", "good"];
    const unknownB = ["acc", "post_comment", "new-b", "good"];
    expect(plan(queue(unknownA, unknownB))).toEqual([]);
  });

  test("leaves the queue alone when the evidence is a handful of invites", () => {
    const thin = buildBackfeedModel([...invites(good, 10, 5), ...invites(weak, 10, 2)]);
    expect(plan(queue(), thin)).toEqual([]);
  });

  test("acts on a clear gap and not on a marginal one", () => {
    // 34% against 29% on 400 invites each is about 95% sure.
    expect(plan(queue(), buildBackfeedModel([...invites(good, 400, 136), ...invites(weak, 400, 116)])).length).toBe(6);
    // 32% against 29% is about 80%: more likely luck than the bar allows.
    expect(plan(queue(), buildBackfeedModel([...invites(good, 400, 128), ...invites(weak, 400, 116)]))).toEqual([]);
    // 33% against 29% is about 92%. Nine in ten is not sure enough either: a
    // queue has dozens of pairs of kinds, and at 85% a few pass by luck.
    expect(plan(queue(), buildBackfeedModel([...invites(good, 400, 133), ...invites(weak, 400, 116)]))).toEqual([]);
  });

  test("an untried kind keeps its place: it is neither moved ahead nor pushed back on a borrowed rate", () => {
    const tried = (count: number, hits: number) =>
      buildBackfeedModel([...invites(good, count, hits), ...invites(weak, 400, 60)]);
    // 14 of 19 looks far better than 15%, and is one invite short of counting.
    expect(plan(queue(), tried(19, 14))).toEqual([]);
    expect(plan(queue(), tried(20, 15)).length).toBe(6);
    // A campaign nobody has invited from yet borrows its signal's rate, here
    // about 33%: clearly above the poor campaign's 15% and clearly below the
    // good one's 50%. Neither gap is evidence about the new campaign itself.
    const poor = ["acc", "post_comment", "poor-campaign", "good"];
    const fresh = ["acc", "post_comment", "fresh-campaign", "good"];
    const sameSignal = buildBackfeedModel([...invites(good, 400, 200), ...invites(poor, 400, 60)]);
    expect(plan(queue(poor, good), sameSignal).length).toBe(6);
    expect(plan(queue(poor, fresh), sameSignal)).toEqual([]);
    expect(plan(queue(fresh, good), sameSignal)).toEqual([]);
  });

  test("a new campaign still trades on what its signal has shown, so Backfeed is not blind to it for months", () => {
    // The fallback the hierarchy is for: nothing is known about this campaign,
    // and 400 invites say its signal accepts far more than the other signal.
    const fresh = ["acc", "post_comment", "fresh-campaign", "good"];
    expect(plan(queue(weak, fresh)).length).toBe(6);
  });

  test("never moves a lead in the comparison half, so that half stays on today's order", () => {
    expect(plan([...rows("control", "near-control", weak, nearAt), ...rows("control", "far-control", good, farAt)])).toEqual([]);
    // Near side only, then far side only: a comparison lead is neither pushed
    // back nor pulled ahead.
    expect(plan([...rows("control", "near-control", weak, nearAt), ...rows("treated", "far", good, farAt)])).toEqual([]);
    expect(plan([...rows("treated", "near", weak, nearAt), ...rows("control", "far-control", good, farAt)])).toEqual([]);
  });

  test("counts the next invites by place in line, so a queue piled onto one hour still trades", () => {
    // A queue that was paused and woken: every row planned minutes apart.
    const waiting = queue().map((row, index) => ({ ...row, slotAt: NOW + 2 * HOUR + index * 60_000 }));
    expect(plan(waiting).length).toBe(6);
  });

  test("place in line comes from the slot time, not from the order the rows were loaded in", () => {
    const [near, far] = [rows("treated", "near", weak, nearAt), rows("treated", "far", good, farAt)];
    expect(plan([...far, ...near])).toEqual(plan([...near, ...far]));
    expect(plan([...far, ...near]).length).toBe(6);
  });

  test("the best waiting lead takes the slot of the weakest holder, not of a middling one", () => {
    const mid = ["acc", "keyword_search", "mid-campaign", "good"];
    const okay = ["acc", "group_member", "okay-campaign", "good"];
    const four = buildBackfeedModel([
      ...invites(good, 400, 200), ...invites(okay, 400, 160), ...invites(mid, 400, 120), ...invites(weak, 400, 60),
    ]);
    const [midId, weakId] = idsInArm("treated", 2, "near");
    const [okayId, goodId] = idsInArm("treated", 2, "far");
    const waiting: BackfeedWaiting[] = [
      { id: midId, senderId: "acc", slotAt: NOW + 3 * HOUR, path: mid, movable: true },
      { id: weakId, senderId: "acc", slotAt: NOW + 7 * HOUR, path: weak, movable: true },
      { id: okayId, senderId: "acc", slotAt: NOW + 20 * DAY, path: okay, movable: true },
      { id: goodId, senderId: "acc", slotAt: NOW + 21 * DAY, path: good, movable: true },
    ];
    const moves = plan(waiting, four, { nearPerSender: 2 });
    expect(moves.find((move) => move.demoteId === weakId)?.promoteId).toBe(goodId);
  });

  test("a lead in the comparison half still holds its place in line", () => {
    // Four comparison leads are next up, so only two of the six weak leads
    // are among the next six invites and can be traded out.
    const front = rows("control", "front", weak, (index) => NOW + (2 + index * 0.1) * HOUR, 4);
    expect(plan([...front, ...queue()]).length).toBe(2);
  });

  test("rows planned for the same instant do not trade: nothing would change and a real trade would be used up", () => {
    // Ties in time are broken by id, so the weak leads are the next six.
    const sameTime = [...rows("treated", "a-weak", weak, () => NOW + 3 * HOUR), ...rows("treated", "b-good", good, () => NOW + 3 * HOUR)];
    expect(plan(sameTime)).toEqual([]);
    // One minute apart, the same rows do trade.
    const apart = sameTime.map((row, index) => (index >= 6 ? { ...row, slotAt: row.slotAt + 60_000 } : row));
    expect(plan(apart).length).toBe(6);
  });

  test("holds back a kind that accepts more but brings clearly fewer interested replies", () => {
    // Accepting is not the goal. The kind that accepts at 50% here almost
    // never turns into a conversation, the other one does.
    const guarded = buildBackfeedModel([
      ...invites(good, 400, 200),
      ...invites(weak, 340, 20),
      ...invites(weak, 60, 60, { replied: true, interested: true }, "keen-"),
    ]);
    expect(plan(queue(), guarded)).toEqual([]);
  });

  test("the interest guard fires at about 90% sure and stays quiet at about 75%", () => {
    const withInterest = (weakKeen: number, goodKeen: number) =>
      buildBackfeedModel([
        ...invites(good, goodKeen, goodKeen, { replied: true, interested: true }, "keen-"),
        ...invites(good, 400 - goodKeen, 200 - goodKeen),
        ...invites(weak, weakKeen, weakKeen, { replied: true, interested: true }, "keen-"),
        ...invites(weak, 400 - weakKeen, 60 - weakKeen),
      ]);
    expect(plan(queue(), withInterest(24, 20)).length).toBe(6);
    expect(plan(queue(), withInterest(28, 20))).toEqual([]);
  });

  test("holds back a kind that draws clearly more negative replies", () => {
    const guarded = buildBackfeedModel([
      ...invites(good, 320, 120),
      ...invites(good, 80, 80, { replied: true, negative: true }, "cross-"),
      ...invites(weak, 400, 60),
    ]);
    expect(plan(queue(), guarded)).toEqual([]);
  });

  test("one reply does not hold a kind back: a single reply reads as 85% sure whatever the sample", () => {
    // A real workspace's best kind (46% accepted) was blocked by one negative
    // reply in 64 invites.
    const oneNegative = buildBackfeedModel([
      ...invites(good, 1, 1, { replied: true, negative: true }, "cross-"),
      ...invites(good, 399, 199),
      ...invites(weak, 400, 60),
    ]);
    expect(plan(queue(), oneNegative).length).toBe(6);
    const oneInterested = buildBackfeedModel([
      ...invites(good, 400, 200),
      ...invites(weak, 1, 1, { replied: true, interested: true }, "keen-"),
      ...invites(weak, 399, 59),
    ]);
    expect(plan(queue(), oneInterested).length).toBe(6);
  });

  test("a swap needs both leads to be sendable at the time they would get", () => {
    const waiting = queue();
    const nearIds = new Set(waiting.slice(0, 6).map((row) => row.id));
    // The good leads' campaign cannot send at the near slots.
    expect(plan(waiting, model, { canTake: (row, slotAt) => nearIds.has(row.id) || slotAt > NOW + 5 * DAY })).toEqual([]);
    // The weak leads' campaign cannot send at the far slots.
    expect(plan(waiting, model, { canTake: (row, slotAt) => !nearIds.has(row.id) || slotAt <= NOW + 5 * DAY })).toEqual([]);
  });

  test("a lead is never moved back past its limit, however much better the other lead is", () => {
    const limit = (latestAt: number) =>
      queue().map((row, index) => (index < 6 ? { ...row, latestAt } : row));
    // The far slots start 20 days out.
    expect(plan(limit(farAt(0) - 1))).toEqual([]);
    expect(plan(limit(farAt(0))).length).toBe(1);
    expect(plan(limit(farAt(5))).length).toBe(6);
  });

  test("never trades slots between two LinkedIn accounts: each has its own daily cap", () => {
    const waiting = queue().map((row, index) => (index >= 6 ? { ...row, senderId: "other" } : row));
    expect(plan(waiting)).toEqual([]);
  });

  test("does not touch a row that is about to send or one that must keep its slot", () => {
    const waiting = queue().map((row, index) =>
      // 45 minutes out: the tick may load it as due before the trade lands.
      index === 0 ? { ...row, slotAt: NOW + 45 * 60_000 } : index === 1 ? { ...row, movable: false } : row,
    );
    const moves = plan(waiting);
    const touched = new Set(moves.flatMap((move) => [move.promoteId, move.demoteId]));
    expect(touched.has(waiting[0].id)).toBe(false);
    expect(touched.has(waiting[1].id)).toBe(false);
    expect(moves.length).toBe(4);
    // A row that must keep its slot is not pulled ahead either.
    expect(plan(queue().map((row, index) => (index >= 6 ? { ...row, movable: false } : row)))).toEqual([]);
  });
});

describe("backtestBackfeed", () => {
  // A small fixed generator, so the history is the same on every run.
  function generator(seed: number) {
    let state = seed;
    return () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
  }

  function history(rateA: number, rateB: number, sender = "acc") {
    const random = generator(7);
    const rows: BackfeedInvite[] = [];
    for (let day = 0; day < 98; day += 1) {
      for (let slot = 0; slot < 12; slot += 1) {
        const isA = slot % 2 === 0;
        rows.push({
          id: `${sender}-${day}-${slot}`,
          leadId: `${sender}-${day}-${slot}`,
          sentAt: NOW - (130 - day) * DAY + slot * HOUR,
          path: [sender, "post_comment", isA ? "a" : "b", "good"],
          accepted: random() < (isA ? rateA : rateB),
          replied: false, interested: false, negative: false, meeting: false,
        });
      }
    }
    return rows;
  }

  test("scores from the past pick out who accepted later when kinds really differ", () => {
    const result = backtestBackfeed(history(0.6, 0.15));
    expect(result.tested).toBeGreaterThan(300);
    expect(result.auc ?? 0).toBeGreaterThan(0.65);
    expect(result.aucLow ?? 0).toBeGreaterThan(0.5);
    expect(result.topRate ?? 0).toBeGreaterThan((result.allRate ?? 1) + 0.1);
  });

  test("reports a coin flip, not a win, when kinds do not differ, with a range on both sides of it", () => {
    const result = backtestBackfeed(history(0.3, 0.3));
    expect(result.auc ?? 0).toBeGreaterThan(0.42);
    expect(result.auc ?? 1).toBeLessThan(0.58);
    // The range has to be a real interval that admits 0.5 is possible.
    expect(result.aucLow!).toBeLessThan(result.auc! - 0.01);
    expect(result.aucHigh!).toBeGreaterThan(result.auc! + 0.01);
    expect(result.aucLow!).toBeLessThan(0.5);
    expect(result.aucHigh!).toBeGreaterThan(0.5);
  });

  test("scores a week only from invites that had matured 21 days before it, never from the week itself", () => {
    // For three weeks kind b accepts and kind a does not. Then it flips. A
    // back-test that only knows the first three weeks must get the last three
    // exactly wrong, and one that peeks gets some of them right.
    const flip: BackfeedInvite[] = [];
    for (let day = 0; day < 42; day += 1) {
      for (let slot = 0; slot < 12; slot += 1) {
        const isA = slot % 2 === 0;
        flip.push({
          id: `flip-${day}-${slot}`,
          leadId: `flip-${day}-${slot}`,
          sentAt: NOW - (60 - day) * DAY + slot * HOUR,
          path: ["acc", "post_comment", isA ? "a" : "b", "good"],
          accepted: day < 21 ? (isA ? slot === 0 : slot <= 5) : isA,
          replied: false, interested: false, negative: false, meeting: false,
        });
      }
    }
    const result = backtestBackfeed(flip);
    expect(result.weeks).toBe(1);
    expect(result.tested).toBe(84);
    expect(result.auc).toBe(0);
  });

  test("gives no range from fewer than eight sender-weeks, so a short history cannot prove anything", () => {
    // Five weeks of a real difference: the point value looks great.
    const short = history(0.6, 0.15).filter((row) => row.sentAt < NOW - 130 * DAY + 77 * DAY);
    const result = backtestBackfeed(short);
    expect(result.groups).toBeGreaterThan(0);
    expect(result.groups).toBeLessThan(8);
    expect(result.auc ?? 0).toBeGreaterThan(0.65);
    expect(result.aucLow).toBeNull();
    expect(decideBackfeedMode(result, null, BACKFEED_PROVEN_DAYS)).toEqual({ mode: "watching", reason: "not_enough_history" });
    // Seven scored sender-weeks give no range, eight do.
    const cut = (days: number) => backtestBackfeed(history(0.6, 0.15).filter((row) => row.sentAt < NOW - 130 * DAY + days * DAY));
    expect(cut(84)).toMatchObject({ groups: 7, aucLow: null });
    expect(cut(85).groups).toBe(8);
    expect(cut(85).aucLow ?? 0).toBeGreaterThan(0.5);
  });

  test("empty comparisons cannot make one successful pair look like eight weeks of evidence", () => {
    const training = history(0.6, 0.15).slice(0, 100);
    const rows = training.slice();
    for (let week = 5; week < 13; week++) {
      const sentAt = training[0].sentAt + week * 7 * DAY;
      rows.push({ ...training[0], id: `hit-${week}`, sentAt, accepted: true });
      if (week === 12) rows.push({ ...training[1], id: "miss", sentAt, accepted: false });
    }
    expect(backtestBackfeed(rows)).toMatchObject({ groups: 8, pairs: 1, aucLow: null, aucHigh: null });
  });

  test("reusing the same few accepted invites in many pairs is still thin evidence", () => {
    const rows = history(0.6, 0.15).slice(0, 100);
    for (let week = 5; week < 13; week++) {
      const sentAt = rows[0].sentAt + week * 7 * DAY;
      rows.push({ ...rows[0], id: `hit-${week}`, sentAt, accepted: true });
      for (let i = 0; i < 20; i++) {
        rows.push({ ...rows[1], id: `miss-${week}-${i}`, sentAt, accepted: false });
      }
    }
    expect(backtestBackfeed(rows)).toMatchObject({ groups: 8, pairs: 160, aucLow: null });
  });

  test("a modest gap that could still be luck is not proven: the low end is the 1 in 40 case, not the typical one", () => {
    // 33% against 27% over 14 weeks. Most resamples land above a coin flip,
    // so a looser low end would call this proven and start moving leads.
    const result = backtestBackfeed(history(0.33, 0.27));
    expect(result.auc ?? 0).toBeGreaterThan(0.51);
    expect(result.aucLow ?? 1).toBeLessThan(0.5);
    expect(decideBackfeedMode(result, null, BACKFEED_PROVEN_DAYS).mode).toBe("watching");
  });

  test("compares invites only inside one sender, or two accounts with different rates would look like a win", () => {
    const one = backtestBackfeed(history(0.3, 0.3));
    const two = backtestBackfeed([...history(0.3, 0.3), ...history(0.3, 0.3, "other")], { minTrain: 200 });
    expect(two.pairs).toBe(one.pairs * 2);
    expect(two.groups).toBe(one.groups * 2);
  });

  test("when every score ties, the better-scored half is no better than everyone", () => {
    // At sender depth every invite of a sender scores the same. The accepted
    // ones come first in each week, so taking tied rows in arrival order would
    // report a win.
    const rows: BackfeedInvite[] = [];
    for (let day = 0; day < 70; day += 1) {
      for (let slot = 0; slot < 6; slot += 1) {
        rows.push({
          id: `tie-${day}-${slot}`,
          leadId: `tie-${day}-${slot}`,
          sentAt: day * DAY + slot * HOUR,
          path: ["acc", "post_comment", "a", "good"],
          accepted: day % 7 < 3,
          replied: false, interested: false, negative: false, meeting: false,
        });
      }
    }
    const result = backtestBackfeed(rows, { depth: 1 });
    expect(result.auc).toBe(0.5);
    expect(result.topRate).toBeCloseTo(result.allRate ?? -1, 6);
  });

  test("says nothing was tested when too few invites had matured to learn from", () => {
    const old = invites(["acc", "post_comment", "a", "good"], 40, 10, { sentAt: NOW - 60 * DAY });
    const later = invites(["acc", "post_comment", "b", "good"], 40, 10, { sentAt: NOW - 10 * DAY });
    const result = backtestBackfeed([...old, ...later]);
    expect(result.tested).toBe(0);
    expect(result.auc).toBeNull();
  });
});

describe("backfeedInvites", () => {
  const iso = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();
  const lead = { outreachStatus: "invited" as const, signalType: "post_comment" as const, leadReason: "", fitScore: 80 };
  const row = (id: string, daysAgo: number, extra: Partial<BackfeedHistoryRow> = {}): BackfeedHistoryRow => ({
    id,
    leadId: id,
    campaignId: "camp",
    senderId: "acc",
    status: "stopped",
    inviteExpired: true,
    connectionSentAt: iso(daysAgo),
    updatedAt: iso(daysAgo - 21),
    ...extra,
  });
  const build = (rows: BackfeedHistoryRow[], leadOf: (id: string) => typeof lead | { outreachStatus: string } = () => lead) =>
    backfeedInvites({
      rows,
      leads: new Map(rows.map((item) => [item.leadId, { ...lead, ...leadOf(item.leadId) } as typeof lead])),
      threads: new Map(),
      nowMs: NOW,
    });

  test("counts an invite only once it is old enough to have an answer, and only inside the history window", () => {
    const { invites: counted } = build([row("too-new", 20), row("counted", 22), row("oldest", 149), row("too-old", 151)]);
    expect(counted.map((invite) => invite.id)).toEqual(["oldest", "counted"]);
    expect(counted[1]).toMatchObject({ path: ["acc", "post_comment", "camp", "good"], accepted: false });
  });

  test("a second invite to the same person is left out: the answer belongs to the lead and would count twice", () => {
    const rows = [row("first", 60), { ...row("second", 40), leadId: "first" }];
    const result = build(rows);
    expect(result.invites.map((invite) => invite.id)).toEqual(["first"]);
    expect(result.leftOut.duplicate).toBe(1);
  });

  test("drops everything from the first invite nobody was watching, accepted ones too", () => {
    // The sender lost its account 30 days ago. Invites sent in the three weeks
    // before that were still pending and were never given up on. The ones
    // that had accepted by then are known, the rest are not: counting either
    // alone is wrong.
    const rows = [
      row("watched-no", 80),
      row("watched-yes", 70, { status: "connected", inviteExpired: undefined }),
      row("stuck", 45, { status: "connection_sent", inviteExpired: undefined }),
      row("early-accept", 40, { status: "connected", inviteExpired: undefined }),
      row("stuck-2", 35, { status: "connection_sent", inviteExpired: undefined }),
      // Another campaign of the same sender was fully watched.
      row("other-campaign", 40, { campaignId: "other" }),
    ];
    const result = build(rows);
    expect(result.invites.map((invite) => invite.id)).toEqual(["watched-no", "watched-yes", "other-campaign"]);
    expect(result.leftOut.unwatched).toBe(3);
  });

  test("one invite stuck pending does not black out its sender and campaign when later invites were given up on", () => {
    // The tick cannot give up on a lead whose profile it can no longer read,
    // so that row stays pending for good. One such row 140 days back used to
    // drop 830 of a campaign's 903 invites and turn Backfeed off there.
    const rows = [
      row("before", 100),
      row("stuck", 90, { status: "connection_sent", inviteExpired: undefined }),
      row("later-accept", 80, { status: "connected", inviteExpired: undefined }),
      row("later-no", 70),
    ];
    const result = build(rows);
    expect(result.invites.map((invite) => invite.id)).toEqual(["before", "later-accept", "later-no"]);
    expect(result.leftOut).toMatchObject({ unknown: 1, unwatched: 0 });
  });

  test("a paused agent's invites are left out whole, though another agent keeps the same campaign watched", () => {
    // Two agents feed one campaign from one account, and one is paused. The
    // tick defers that agent's sent invites every day, so it never gives up
    // on them, while the ones that accept are still marked. Counting those
    // accepts and dropping the rest read its last weeks as 11 accepted of 11
    // when the truth was 11 of 42, and that kind of lead was moved ahead.
    const rows = [
      row("paused-early-accept", 60, { status: "connected", inviteExpired: undefined }),
      row("running-no", 58),
      row("paused-stuck", 55, { status: "connection_sent", inviteExpired: undefined }),
      row("running-yes", 52, { status: "connected", inviteExpired: undefined }),
      row("paused-stuck-2", 50, { status: "connection_sent", inviteExpired: undefined }),
      row("paused-late-accept", 45, { status: "connected", inviteExpired: undefined }),
      row("running-no-2", 30),
    ];
    const result = backfeedInvites({
      rows,
      leads: new Map(
        rows.map((item) => [
          item.leadId,
          { ...lead, sourceAgentId: item.id.startsWith("paused") ? "paused-agent" : "running-agent" },
        ]),
      ),
      threads: new Map(),
      nowMs: NOW,
    });
    // The running agent's give-ups say nothing about the paused agent's
    // invites: from its first stuck invite on, its accepts go too.
    expect(result.invites.map((invite) => invite.id)).toEqual([
      "paused-early-accept", "running-no", "running-yes", "running-no-2",
    ]);
    expect(result.leftOut).toMatchObject({ unwatched: 3, unknown: 0 });
  });

  test("a pending invite after the last give-up still starts an unwatched period: nothing shows anyone checked since", () => {
    const rows = [
      row("stuck", 90, { status: "connection_sent", inviteExpired: undefined }),
      row("given-up", 70),
      row("pending", 50, { status: "connection_sent", inviteExpired: undefined }),
      row("accepted-after", 40, { status: "connected", inviteExpired: undefined }),
      // A give-up from before the flag existed is stored like a user's own
      // stop, so it is not taken as proof the tick was watching.
      row("old-style-no", 30, { inviteExpired: undefined }),
    ];
    const result = build(rows);
    expect(result.invites.map((invite) => invite.id)).toEqual(["given-up"]);
    expect(result.leftOut).toMatchObject({ unknown: 1, unwatched: 3 });
  });

  test("an invite with no known answer is left out, and does not hide a later invite to the same person", () => {
    const rows = [
      // Stopped five days in: nobody checked it again.
      row("early-stop", 60, { inviteExpired: undefined, updatedAt: iso(55) }),
      { ...row("second-try", 40), leadId: "early-stop" },
      row("lead-deleted", 50),
    ];
    const result = backfeedInvites({
      rows,
      leads: new Map([["early-stop", lead]]),
      threads: new Map(),
      nowMs: NOW,
    });
    expect(result.invites.map((invite) => invite.id)).toEqual(["second-try"]);
    expect(result.leftOut).toEqual({ unknown: 1, duplicate: 0, missingLead: 1, unwatched: 0 });
  });

  test("a pending invite the lead record says was accepted does not start an unwatched period", () => {
    const rows = [row("accepted-on-lead", 60, { status: "connection_sent", inviteExpired: undefined }), row("later", 40)];
    const result = build(rows, (id) => (id === "accepted-on-lead" ? { outreachStatus: "connected" } : lead));
    expect(result.invites.length).toBe(2);
    expect(result.leftOut.unwatched).toBe(0);
  });

  test("reads the reply from the thread of the lead, so the guards see interest the status fields forgot", () => {
    const rows = [row("keen", 50, { status: "connected", inviteExpired: undefined })];
    const thread = {
      messages: [{ id: "m", direction: "inbound" as const, senderName: "x", body: "x", createdAt: iso(40) }],
      replyIntent: "hot" as const,
      replyIntentConfidence: 0.9,
      replyIntentAt: iso(39),
    };
    const result = backfeedInvites({ rows, leads: new Map([["keen", lead]]), threads: new Map([["keen", thread]]), nowMs: NOW });
    expect(result.invites[0]).toMatchObject({ accepted: true, replied: true, interested: true });
  });
});

describe("backfeedHeldReason", () => {
  const base = {
    enrollment: {},
    campaign: { groupId: "g1" },
    lead: {
      outreachStatus: "new" as const,
      groupIds: ["g1"],
      sourceAgentId: "agent",
      name: "Ada Lovelace",
      linkedInUrl: "https://www.linkedin.com/in/ada",
      company: "Analytical Engines",
      location: "London, United Kingdom",
    },
    agents: new Map([["agent", { status: "active" as const, leadsOnly: false }]]),
    exclusions: buildExclusionKeys([]),
    senderUsable: true,
    senderCoolingDown: false,
  };
  type Input = Parameters<typeof backfeedHeldReason>[0];
  const reason = (change: Partial<Input> = {}) => backfeedHeldReason({ ...base, ...change } as Input);

  test("a healthy waiting invite may trade", () => {
    expect(reason()).toBe("");
  });

  test("a row the tick will stop or park when it comes due keeps its slot, or the slot would go out empty", () => {
    expect(reason({ senderUsable: false })).not.toBe("");
    expect(reason({ senderCoolingDown: true })).not.toBe("");
    expect(reason({ lead: undefined })).not.toBe("");
    expect(reason({ lead: { ...base.lead, outreachStatus: "invited" } })).not.toBe("");
    expect(reason({ lead: { ...base.lead, groupIds: ["other"] } })).not.toBe("");
    expect(reason({ agents: new Map() })).toBe("agent deleted");
    expect(reason({ agents: new Map([["agent", { status: "paused" as const }]]) })).toBe("agent paused");
    expect(reason({ agents: new Map([["agent", { status: "active" as const, leadsOnly: true }]]) })).toBe("leads-only agent");
    expect(reason({ lead: { ...base.lead, name: "LinkedIn Member" } })).toBe("anonymized profile");
    expect(reason({ enrollment: { pendingAction: { kind: "connection", stepIndex: 0, startedAt: "x" } } })).toBe("mid-send");
    expect(reason({ enrollment: { inviteCooldownParkedAt: "2026-12-23T00:00:00.000Z" } })).not.toBe("");
  });

  test("a person blocked in Settings keeps their slot: Settings beat every agent", () => {
    const exclusions = buildExclusionKeys([{ kind: "company", key: companyExclusionKey("Analytical Engines") }]);
    expect(reason({ exclusions })).toBe("blocked in Settings");
  });

  test("a failed row keeps its slot, since its time is a retry date, except for the one error that is not about the lead", () => {
    expect(reason({ enrollment: { lastError: "LinkedIn refused this invite." } })).toBe("failed");
    // Left on healthy rows after a reconnect until each one is sent. Holding
    // those froze a whole queue of 7,797 invites.
    expect(reason({ enrollment: { lastError: MISSING_ACCOUNT_ERROR } })).toBe("");
  });
});

describe("compareBackfeedArms", () => {
  // `count` answered invites in one half, the first `hits` accepted.
  const arm = (side: "control" | "treated", count: number, hits: number, extra: Partial<BackfeedInvite> = {}, prefix = "") =>
    idsInArm(side, count, `${prefix}${side}`).map((id, index): BackfeedInvite => ({
      id,
      leadId: id,
      sentAt: NOW - 30 * DAY,
      path: ["acc", "post_comment", "camp", "good"],
      accepted: index < hits,
      replied: false,
      interested: false,
      negative: false,
      meeting: false,
      ...extra,
    }));
  const since = NOW - 60 * DAY;

  test("says nothing until both halves have enough answered invites", () => {
    const result = compareBackfeedArms([...arm("treated", 49, 0), ...arm("control", 200, 100)], since);
    expect(result).toMatchObject({ sure: null, worse: "" });
    expect(result.treated.invites).toBe(49);
  });

  test("counts only invites sent since Backfeed began acting, or old results would decide a new run", () => {
    const before = arm("treated", 300, 0, { sentAt: since - DAY }, "old-");
    const result = compareBackfeedArms([...before, ...arm("treated", 100, 40), ...arm("control", 100, 30)], since);
    expect(result.treated).toMatchObject({ invites: 100, accepted: 40 });
    expect(result.worse).toBe("");
  });

  test("the ranked half accepting clearly less stops Backfeed, and accepting more does not", () => {
    const worse = compareBackfeedArms([...arm("treated", 200, 40), ...arm("control", 200, 70)], since);
    expect(worse.worse).toBe("accepted");
    expect(decideBackfeedMode({ aucLow: 0.6 }, worse, BACKFEED_PROVEN_DAYS)).toEqual({ mode: "paused", reason: "worse_accepted" });
    const better = compareBackfeedArms([...arm("treated", 200, 70), ...arm("control", 200, 40)], since);
    expect(better.worse).toBe("");
    expect(better.sure ?? 0).toBeGreaterThan(0.99);
    expect(decideBackfeedMode({ aucLow: 0.6 }, better, BACKFEED_PROVEN_DAYS)).toEqual({ mode: "acting", reason: "proven" });
  });

  test("a small gap is not a reason to stop: it has to be clearly worse", () => {
    const result = compareBackfeedArms([...arm("treated", 200, 56), ...arm("control", 200, 62)], since);
    expect(result.worse).toBe("");
  });

  test("a gap that would be sure enough for a trade is not enough to stop for good", () => {
    // 20% against 31% on 200 each is 99.4% sure. The halves are compared every
    // day and one "worse" is final, so over a year of looks that level stops
    // most workspaces where nothing is wrong.
    const accepted = compareBackfeedArms([...arm("treated", 200, 40), ...arm("control", 200, 62)], since);
    expect(1 - (accepted.sure ?? 1)).toBeGreaterThan(0.99);
    expect(accepted.worse).toBe("");
    const keen = { replied: true, interested: true };
    const interested = compareBackfeedArms(
      [
        ...arm("treated", 186, 46), ...arm("treated", 14, 14, keen, "keen-"),
        ...arm("control", 170, 30), ...arm("control", 30, 30, keen, "keen-"),
      ],
      since,
    );
    expect(interested.worse).toBe("");
    const cross = { replied: true, negative: true };
    const negative = compareBackfeedArms(
      [
        ...arm("treated", 185, 45), ...arm("treated", 15, 15, cross, "cross-"),
        ...arm("control", 195, 55), ...arm("control", 5, 5, cross, "cross-"),
      ],
      since,
    );
    expect(negative.worse).toBe("");
  });

  test("looking every day does not stop workspaces where ranking changes nothing", () => {
    // 100 workspaces whose two halves accept and reply alike, compared once a
    // day for 129 days the way the daily run does. At the level used for
    // trades about half of them stopped themselves.
    let state = 20261224;
    const random = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    let stopped = 0;
    for (let workspace = 0; workspace < 100; workspace += 1) {
      const sent: BackfeedInvite[] = [];
      for (let day = 0; day < 129; day += 1) {
        for (let slot = 0; slot < 12; slot += 1) {
          const id = `w${workspace}-${day}-${slot}`;
          const accepted = random() < 0.25;
          const reply = accepted ? random() : 1;
          sent.push({
            id, leadId: id, sentAt: since + day * DAY + slot, path: ["acc", "post_comment", "camp", "good"],
            accepted, replied: reply < 0.3, interested: reply < 0.08, negative: reply >= 0.08 && reply < 0.12, meeting: false,
          });
        }
        if (compareBackfeedArms(sent, since).worse) {
          stopped += 1;
          break;
        }
      }
    }
    expect(stopped).toBeLessThan(5);
  }, 30_000);

  test("gives a verdict once both halves have 50 answered invites, not much later", () => {
    // A workspace sending 10 invites a day gets there about a month after the
    // first trade. A higher minimum would leave real harm unseen for longer.
    expect(compareBackfeedArms([...arm("treated", 60, 20), ...arm("control", 60, 20)], since).sure).toBeCloseTo(0.5, 5);
    expect(compareBackfeedArms([...arm("treated", 60, 2), ...arm("control", 60, 30)], since).worse).toBe("accepted");
  });

  test("four complaints do not stop it, even when every accepted lead complained", () => {
    const cross = { replied: true, negative: true };
    const few = (complaints: number) =>
      compareBackfeedArms(
        [
          ...arm("treated", 60 - complaints, 0), ...arm("treated", complaints, complaints, cross, "cross-"),
          ...arm("control", 60, 10),
        ],
        since,
      ).worse;
    expect(few(4)).toBe("");
    expect(few(5)).toBe("negative");
  });

  test("complaints are measured against accepted invites: the half that accepts more is not stopped for being accepted", () => {
    // Both halves draw a complaint from 1 in 5 of the people who accept. Per
    // invite the ranked half has four times as many.
    const cross = { replied: true, negative: true };
    const result = compareBackfeedArms(
      [
        ...arm("treated", 360, 160), ...arm("treated", 40, 40, cross, "cross-"),
        ...arm("control", 390, 40), ...arm("control", 10, 10, cross, "cross-"),
      ],
      since,
    );
    expect(result.treated).toMatchObject({ accepted: 200, negative: 40 });
    expect(result.worse).toBe("");
  });

  test("more accepts with clearly fewer interested replies or more complaints still stops it", () => {
    const keen = { replied: true, interested: true };
    const fewerInterested = compareBackfeedArms(
      [
        ...arm("treated", 200, 80), ...arm("control", 170, 30),
        ...arm("control", 30, 30, keen, "keen-"),
      ],
      since,
    );
    expect(fewerInterested.worse).toBe("interested");
    const cross = { replied: true, negative: true };
    const moreNegative = compareBackfeedArms(
      [
        ...arm("treated", 170, 50), ...arm("treated", 30, 30, cross, "cross-"),
        ...arm("control", 200, 60),
      ],
      since,
    );
    expect(moreNegative.worse).toBe("negative");
  });
});

describe("decideBackfeedMode", () => {
  const days = BACKFEED_PROVEN_DAYS;

  test("only watches while the scores are not proven here: when unsure it leaves the queue alone", () => {
    expect(decideBackfeedMode({ aucLow: null }, null, days)).toEqual({ mode: "watching", reason: "not_enough_history" });
    expect(decideBackfeedMode({ aucLow: 0.49 }, null, days)).toEqual({ mode: "watching", reason: "scores_not_proven" });
    expect(decideBackfeedMode({ aucLow: 0.5 }, null, days)).toEqual({ mode: "watching", reason: "scores_not_proven" });
    expect(decideBackfeedMode({ aucLow: 0.53 }, null, days)).toEqual({ mode: "acting", reason: "proven" });
  });

  test("one good day is not proof: the scores must hold for two weeks of daily runs before anything moves", () => {
    // The back-test is run again every day. Where kinds do not differ at all,
    // 4 workspaces in 10 read "proven" on some day out of 90.
    expect(days).toBe(14);
    expect(decideBackfeedMode({ aucLow: 0.6 }, null, 1)).toEqual({ mode: "watching", reason: "proving" });
    expect(decideBackfeedMode({ aucLow: 0.6 }, null, 13)).toEqual({ mode: "watching", reason: "proving" });
    expect(decideBackfeedMode({ aucLow: 0.6 }, null, 14)).toEqual({ mode: "acting", reason: "proven" });
  });
});

describe("planBackfeedRestore", () => {
  const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T10:00:00.000Z`;

  test("a trade is put back: each lead returns to the slot it held before", () => {
    const plan = planBackfeedRestore([
      { id: "promoted", sender: "acc", slot: at(24), from: at(30) },
      { id: "demoted", sender: "acc", slot: at(30), from: at(24) },
    ]);
    expect(plan).toContainEqual({ id: "promoted", slot: at(30) });
    expect(plan).toContainEqual({ id: "demoted", slot: at(24) });
  });

  test("when a partner is gone the rest share the slots they still hold, in their old order, and no time is invented", () => {
    // Two trades were made. One promoted lead has since been sent, so its
    // partner's old slot is in the past and must not come back.
    const rows = [
      { id: "demoted-a", sender: "acc", slot: at(30), from: at(20) },
      { id: "promoted-b", sender: "acc", slot: at(25), from: at(31) },
      { id: "demoted-b", sender: "acc", slot: at(31), from: at(25) },
    ];
    const plan = new Map(planBackfeedRestore(rows).map((item) => [item.id, item.slot]));
    expect([...plan.values()].sort()).toEqual(rows.map((item) => item.slot).sort());
    expect(plan.get("demoted-a")).toBe(at(25));
    expect(plan.get("demoted-b")).toBe(at(30));
    expect(plan.get("promoted-b")).toBe(at(31));
  });

  test("a lead is not put back into a slot its campaign may not send in: it keeps the one it holds", () => {
    // Two trades, both promoted leads since sent. By old order the two leads
    // left would swap, but "night-owl" may not be sent at the earlier slot.
    // The tick would find it outside its window and plan it a new time at the
    // end of the line, so it stays, and the other lead then has nothing to
    // swap with.
    const rows = [
      { id: "night-owl", sender: "acc", slot: at(30), from: at(20) },
      { id: "early-bird", sender: "acc", slot: at(25), from: at(22) },
    ];
    expect(planBackfeedRestore(rows)).toContainEqual({ id: "night-owl", slot: at(25) });
    const plan = planBackfeedRestore(rows, (id, slot) => !(id === "night-owl" && slot === at(25)));
    expect(plan).toEqual([{ id: "early-bird", slot: at(25) }]);
  });

  test("the rest still go back when one lead has to stay", () => {
    const rows = [
      { id: "stays", sender: "acc", slot: at(29), from: at(20) },
      { id: "a", sender: "acc", slot: at(28), from: at(21) },
      { id: "b", sender: "acc", slot: at(24), from: at(27) },
    ];
    // "stays" may only be sent at the slot it holds.
    const plan = new Map(
      planBackfeedRestore(rows, (id, slot) => id !== "stays" || slot === at(29)).map((item) => [item.id, item.slot]),
    );
    expect(plan.has("stays")).toBe(false);
    expect(plan.get("a")).toBe(at(24));
    expect(plan.get("b")).toBe(at(28));
  });

  test("a lead that keeps the slot it holds is never asked whether it may be sent there", () => {
    const rows = [{ id: "alone", sender: "acc", slot: at(30), from: at(20) }];
    expect(planBackfeedRestore(rows, () => false)).toEqual([{ id: "alone", slot: at(30) }]);
  });

  test("slots never cross LinkedIn accounts: each account keeps its own count of invites per day", () => {
    // The lone row's old slot is earlier than anything the other account
    // holds. Pooled, it would take that account's first slot.
    const plan = new Map(
      planBackfeedRestore([
        { id: "lone", sender: "acc", slot: at(30), from: at(20) },
        { id: "b1", sender: "other", slot: at(22), from: at(28) },
        { id: "b2", sender: "other", slot: at(28), from: at(22) },
      ]).map((item) => [item.id, item.slot]),
    );
    expect(plan.get("lone")).toBe(at(30));
    expect(plan.get("b1")).toBe(at(28));
    expect(plan.get("b2")).toBe(at(22));
  });

  // Days counted from one base, so a case can run past the end of a month.
  const day = (n: number) => new Date(Date.UTC(2026, 11, 1, 10) + n * 86_400_000).toISOString();

  test("an undo keeps the three week limit: a lead is not handed a slot later than its old one and 21 days after the slot it first held", () => {
    // "early" first held day 0 and was moved back to day 19. The tick then
    // re-planned it to day 24, and a later run moved it ahead to day 22. Another
    // pair's promoted lead has been sent, so its partner still sits on day 41.
    const rows = [
      { id: "early", sender: "acc", slot: day(22), from: day(24), firstSlot: day(0) },
      { id: "partner", sender: "acc", slot: day(24), from: day(22), firstSlot: day(22) },
      { id: "far", sender: "acc", slot: day(41), from: day(20), firstSlot: day(20) },
    ];
    // By old order alone "early" would get day 41: 41 days after its first
    // slot, and 17 days later than where the tick had it. A customer who
    // switches Backfeed off must not find a lead pushed further back by that.
    const unlimited = planBackfeedRestore(rows.map((row) => ({ ...row, firstSlot: undefined })));
    expect(unlimited).toContainEqual({ id: "early", slot: day(41) });

    const plan = new Map(planBackfeedRestore(rows).map((item) => [item.id, item.slot]));
    // It keeps the slot it holds. The other two share theirs, each inside its
    // own three weeks.
    expect(plan.has("early")).toBe(false);
    expect(plan.get("far")).toBe(day(24));
    expect(plan.get("partner")).toBe(day(41));
    const limit = (row: (typeof rows)[number]) =>
      Math.max(Date.parse(row.from), Date.parse(row.firstSlot) + BACKFEED_MAX_DELAY_DAYS * 86_400_000);
    for (const row of rows) expect(Date.parse(plan.get(row.id) ?? row.slot)).toBeLessThanOrEqual(limit(row));
    // No slot is lost or used twice.
    expect(rows.map((row) => plan.get(row.id) ?? row.slot).sort()).toEqual(rows.map((row) => row.slot).sort());
  });

  test("a lead always may go back to its own old slot, even one the tick had planned past its three weeks", () => {
    // The tick, not Backfeed, put "late" on day 45. Backfeed then moved it
    // ahead to day 30. Refusing day 45 here would leave its partner 15 days
    // late with nothing left to undo it.
    const plan = planBackfeedRestore([
      { id: "late", sender: "acc", slot: day(30), from: day(45), firstSlot: day(0) },
      { id: "partner", sender: "acc", slot: day(45), from: day(30), firstSlot: day(30) },
    ]);
    expect(plan).toContainEqual({ id: "late", slot: day(45) });
    expect(plan).toContainEqual({ id: "partner", slot: day(30) });
  });
});

test("the limit on moving a lead back is the give-up period: three weeks, not open-ended", () => {
  expect(BACKFEED_MAX_DELAY_DAYS).toBe(21);
});
