import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { buildExclusionKeys, companyExclusionKey } from "../exclusions";
import { ALSO_POSTS } from "../linkedin-activity";
import {
  BACKFEED_ARM_MIN_INVITES,
  BACKFEED_CONFIDENCE,
  BACKFEED_HISTORY_DAYS,
  BACKFEED_MAX_DELAY_DAYS,
  MISSING_ACCOUNT_ERROR,
  backfeedArm,
  backfeedChance,
  backfeedEstimate,
  backfeedHeldReason,
  backfeedInvites,
  backfeedKind,
  backfeedKindResults,
  backfeedPath,
  buildBackfeedModel,
  compareBackfeedArms,
  crowdedInvites,
  inviteAccepted,
  inviteReplied,
  latestSlot,
  planBackfeedMoves,
  planBackfeedRestore,
  probabilityHigher,
  replyFacts,
  type BackfeedHistoryRow,
  type BackfeedInvite,
  type BackfeedMove,
  type BackfeedWaiting,
} from "./backfeed";
import { abVariantFor } from "./outreach-rules";
import { OWNER_MESSAGED_OUTREACH_ERROR } from "./reply-automation-policy";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-23T09:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

// `count` invites of one kind that all had weeks to answer: the first
// `accepted` accepted and the first `talked` of those wrote back.
function invites(
  path: string[],
  count: number,
  accepted: number,
  talked = 0,
  extra: Partial<BackfeedInvite> = {},
): BackfeedInvite[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `${path.join("-")}-${index}`,
    leadId: `${path.join("-")}-${index}`,
    sentAt: NOW - 60 * DAY,
    waitedDays: 60,
    path,
    accepted: index < accepted,
    replied: index < talked,
    interested: false,
    negative: false,
    meeting: false,
    ...extra,
  }));
}

// Ids on the side Backfeed may rank, or on the side it must leave alone.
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

function randomFrom(seed: number) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

describe("inviteAccepted", () => {
  const sent = { connectionSentAt: "2026-11-01T10:00:00.000Z" };

  test("a lead the owner messaged by hand counts as accepted, or the customer's best leads would mark their own kind down", () => {
    // The takeover wrote "stopped" on both records, erasing the acceptance.
    expect(inviteAccepted({ ...sent, status: "stopped", lastError: OWNER_MESSAGED_OUTREACH_ERROR }, "stopped")).toBe(true);
  });

  test("either record can be the one that remembers the accept", () => {
    expect(inviteAccepted({ ...sent, status: "stopped" }, "messaged")).toBe(true);
    expect(inviteAccepted({ ...sent, status: "connected" }, "invited")).toBe(true);
    expect(inviteAccepted({ ...sent, status: "message_sent" }, "invited")).toBe(true);
  });

  test("an invite that is pending, given up on or stopped has not been accepted", () => {
    expect(inviteAccepted({ ...sent, status: "connection_sent" }, "invited")).toBe(false);
    expect(inviteAccepted({ ...sent, status: "stopped" }, "invited")).toBe(false);
    expect(inviteAccepted({ ...sent, status: "stopped", lastError: "Recipient unreachable" }, "stopped")).toBe(false);
  });

  test("the one error a waiting row may trade with is the text the tick writes", () => {
    // backfeedHeldReason. A reworded text would freeze every row that has it.
    const tick = readFileSync(join(import.meta.dir, "automation.ts"), "utf8");
    expect(tick).toContain(`lastError: "${MISSING_ACCOUNT_ERROR}"`);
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

describe("backfeedKind", () => {
  const observed = (daysAgo: number, extra: object = {}) => ({
    signalType: "post_comment" as const, signalSource: "", leadReason: "", signalObservedAt: iso(NOW - daysAgo * DAY), ...extra,
  });

  test("someone who commented or posted is that kind for 30 days, then a searched lead again", () => {
    // What they did is the reason to write. A month later it is no reason.
    expect(backfeedKind(observed(0), NOW)).toEqual({ kind: "comment", signalAt: NOW });
    expect(backfeedKind(observed(30), NOW)).toEqual({ kind: "comment", signalAt: NOW - 30 * DAY });
    expect(backfeedKind({ ...observed(30), signalObservedAt: iso(NOW - 30 * DAY - 1) }, NOW)).toEqual({ kind: "search" });
    expect(backfeedKind(observed(3, { signalType: "topic_post" }), NOW).kind).toBe("post");
    expect(backfeedKind(observed(3, { signalType: "post_reaction" }), NOW).kind).toBe("reaction");
    expect(backfeedKind(observed(3, { signalType: "funding" }), NOW).kind).toBe("news");
  });

  test("the two groups the lead finder looks for are kinds of their own", () => {
    // It stops looking for one that answers no better. Counted with the
    // commenters Steal Customers finds, bad topics would never show.
    expect(backfeedKind(observed(3, { signalSource: 'topic "cold outreach"' }), NOW).kind).toBe("topic");
    expect(backfeedKind(observed(3, { signalSource: "competitor Acme" }), NOW).kind).toBe("comment");
    const posts = { signalType: "title_search", signalSource: `LinkedIn title "Founder"${ALSO_POSTS}` };
    expect(backfeedKind(observed(3, posts), NOW)).toEqual({ kind: "poster", signalAt: NOW - 3 * DAY });
    expect(backfeedKind(observed(31, posts), NOW)).toEqual({ kind: "search" });
  });

  test("a signal that had not happened yet, or has no date, does not count", () => {
    // An invite is judged by what was known on the day it went out.
    expect(backfeedKind(observed(-1), NOW)).toEqual({ kind: "search" });
    expect(backfeedKind(observed(0, { signalObservedAt: undefined }), NOW)).toEqual({ kind: "search" });
    expect(backfeedKind(observed(3, { signalType: "profile_search" }), NOW)).toEqual({ kind: "search" });
  });

  test("an import is its own kind, whatever else is on the lead: the customer picked these people", () => {
    expect(backfeedKind(observed(1, { leadReason: "Imported by the user from CSV" }), NOW)).toEqual({ kind: "csv" });
    expect(backfeedKind(observed(1, { leadReason: "Imported by the user from a LinkedIn search" }), NOW)).toEqual({
      kind: "linkedin_import",
    });
  });

  test("a lead is judged by sender, kind and country, and by no country when its place names none", () => {
    expect(backfeedPath("acc", { ...observed(2), location: "London, United Kingdom" }, NOW)).toEqual(["acc", "comment", "united kingdom"]);
    expect(backfeedPath("acc", { ...observed(2), location: "" }, NOW)).toEqual(["acc", "comment"]);
  });
});

describe("backfeedArm", () => {
  const ids = Array.from({ length: 5000 }, (_, index) => `campaign${index % 7}-lead${index * 13}`);

  test("leaves one lead in five alone, and the same lead always lands on the same side", () => {
    const control = ids.filter((id) => backfeedArm(id) === "control").length;
    expect(control).toBeGreaterThan(880);
    expect(control).toBeLessThan(1120);
    // Pinned: a change to the split would move leads between the two sides
    // in the middle of a comparison.
    expect(["near-0", "near-2", "campaign1-lead13", "good-old-7"].map(backfeedArm)).toEqual(["treated", "control", "treated", "control"]);
  });

  test("is not the A/B side over again, or a message test and Backfeed would be measured on the same split", () => {
    const share = (variant: string) => {
      const side = ids.filter((id) => abVariantFor(id) === variant);
      return side.filter((id) => backfeedArm(id) === "control").length / side.length;
    };
    expect(share("A")).toBeCloseTo(0.2, 1);
    expect(share("B")).toBeCloseTo(0.2, 1);
  });
});

describe("backfeedEstimate", () => {
  const logOdds = (rate: number) => Math.log(rate / (1 - rate));
  const accepts = (rows: BackfeedInvite[], path: string[]) => backfeedEstimate(buildBackfeedModel(rows), path, "accepted");

  test("a kind with no invites gets exactly its head start over a searched lead, in a new workspace and in an old one", () => {
    const old = invites(["acc", "search"], 800, 90, 20);
    for (const rows of [[], old]) {
      const model = buildBackfeedModel(rows);
      for (const outcome of ["accepted", "talked"] as const) {
        // An import has no head start and no invites here, so it reads as the
        // sender's plain rate.
        const plain = logOdds(backfeedEstimate(model, ["acc", "csv"], outcome).mean);
        const ahead = (kind: string) => logOdds(backfeedEstimate(model, ["acc", kind], outcome).mean) - plain;
        expect(ahead("comment")).toBeCloseTo(0.9, 10);
        expect(ahead("post")).toBeCloseTo(0.9, 10);
        expect(ahead("reaction")).toBeCloseTo(0.45, 10);
        expect(ahead("news")).toBeCloseTo(0.45, 10);
      }
    }
  });

  test("a sender who only ever invited people who comment does not pass their rate on to searched leads", () => {
    const comments = invites(["acc", "comment"], 600, 300);
    const searched = accepts(comments, ["acc", "search"]);
    const posts = accepts(comments, ["acc", "post"]);
    expect(logOdds(posts.mean) - logOdds(searched.mean)).toBeCloseTo(0.9, 10);
    expect(searched.mean).toBeLessThan(0.32);
  });

  test("a kind with many invites is judged by what it did, even against its head start", () => {
    const rows = [...invites(["acc", "comment"], 600, 60), ...invites(["acc", "search"], 600, 180)];
    expect(accepts(rows, ["acc", "comment"]).mean).toBeCloseTo(0.1, 1);
    expect(accepts(rows, ["acc", "search"]).mean).toBeCloseTo(0.3, 1);
    expect(accepts(rows, ["acc", "comment"]).mean).toBeLessThan(accepts(rows, ["acc", "search"]).mean);
  });

  test("a few invites move the rate only part of the way", () => {
    const base = invites(["acc", "search"], 600, 180);
    const unseen = accepts(base, ["acc", "csv"]).mean;
    const few = accepts([...base, ...invites(["acc", "csv"], 20, 14)], ["acc", "csv"]).mean;
    expect(few).toBeGreaterThan(unseen + 0.1);
    expect(few).toBeLessThan(0.6);
  });

  test("an invite without an answer counts for as much as its silence says", () => {
    const base = invites(["acc", "search"], 600, 180);
    const after = (waitedDays: number, accepted = 0) =>
      accepts([...base, ...invites(["acc", "csv"], 100, accepted, 0, { waitedDays })], ["acc", "csv"]).mean;
    // Sent this minute: nothing is known, so a kind that was just invited in
    // bulk is not marked down for it. About a tenth of today's rows are such.
    expect(after(0)).toBeCloseTo(accepts(base, ["acc", "csv"]).mean, 2);
    expect(after(5)).toBeLessThan(after(1));
    // After weeks of silence it is a no.
    expect(after(60)).toBeLessThan(0.07);
    // An accept counts in full at once, however new the invite is.
    expect(after(0, 100)).toBeGreaterThan(0.8);
  });

  test("a country refines its own kind and says nothing about another kind", () => {
    const rows = [
      ...invites(["acc", "search", "india"], 300, 150), ...invites(["acc", "search", "germany"], 300, 15),
      ...invites(["acc", "csv", "france"], 300, 80),
    ];
    const rate = (...path: string[]) => accepts(rows, ["acc", ...path]).mean;
    expect(rate("search", "india")).toBeGreaterThan(0.45);
    expect(rate("search", "germany")).toBeLessThan(0.1);
    expect(rate("csv", "india")).toBeCloseTo(rate("csv", "germany"), 10);
    // No known place reads as a country nobody was invited from yet.
    const model = buildBackfeedModel(rows);
    expect(backfeedEstimate(model, ["acc", "search"], "accepted")).toEqual(
      backfeedEstimate(model, ["acc", "search", "japan"], "accepted"),
    );
  });

  test("talking is counted among the people who accepted, since nobody else can write", () => {
    // Half of those who accept talk, in both kinds. Per invite the first one
    // would look five times as talkative.
    const model = buildBackfeedModel([
      ...invites(["acc", "search"], 2000, 1000, 500), ...invites(["acc", "csv"], 2000, 200, 100),
    ]);
    const talks = (kind: string) => backfeedEstimate(model, ["acc", kind], "talked").mean;
    expect(talks("search")).toBeCloseTo(0.5, 1);
    expect(Math.abs(talks("search") - talks("csv"))).toBeLessThan(0.03);
  });

  test("a refusal is not a conversation", () => {
    const no = buildBackfeedModel(invites(["acc", "search"], 400, 200, 200, { negative: true }));
    const yes = buildBackfeedModel(invites(["acc", "search"], 400, 200, 200));
    expect(backfeedEstimate(no, ["acc", "search"], "talked").mean).toBeLessThan(0.05);
    expect(backfeedEstimate(yes, ["acc", "search"], "talked").mean).toBeGreaterThan(0.85);
  });

  test("people who accept anyone and never talk rank below people who accept less and do talk", () => {
    const model = buildBackfeedModel([
      ...invites(["acc", "search"], 500, 350, 7), ...invites(["acc", "csv"], 500, 150, 60),
    ]);
    const [eager, keen] = [["acc", "search"], ["acc", "csv"]];
    expect(backfeedEstimate(model, eager, "accepted").mean).toBeGreaterThan(backfeedEstimate(model, keen, "accepted").mean);
    expect(backfeedChance(model, eager).mean).toBeLessThan(backfeedChance(model, keen).mean);
  });

  test("a kind it has never seen is less certain than one it has seen a lot", () => {
    const model = buildBackfeedModel(invites(["acc", "search"], 1000, 270));
    expect(backfeedEstimate(model, ["acc", "csv"], "accepted").variance).toBeGreaterThan(
      backfeedEstimate(model, ["acc", "search"], "accepted").variance * 2,
    );
  });
});

describe("probabilityHigher", () => {
  const compare = (first: BackfeedInvite[], second: BackfeedInvite[]) => {
    const model = buildBackfeedModel([...first, ...second]);
    return probabilityHigher(
      backfeedEstimate(model, first[0].path, "accepted"),
      backfeedEstimate(model, second[0].path, "accepted"),
    );
  };

  test("the same kind against itself is a coin flip", () => {
    const rows = invites(["acc", "search"], 200, 60);
    expect(compare(rows, rows)).toBeCloseTo(0.5, 6);
  });

  test("a large gap on plenty of invites is near certain, either way round", () => {
    const [good, weak] = [invites(["acc", "csv"], 400, 200), invites(["acc", "search"], 400, 60)];
    expect(compare(good, weak)).toBeGreaterThan(0.99);
    expect(compare(weak, good)).toBeLessThan(0.01);
  });

  test("the same gap on a handful of invites is mostly luck", () => {
    expect(compare(invites(["acc", "csv"], 10, 5), invites(["acc", "search"], 10, 2))).toBeLessThan(0.9);
  });
});

describe("planBackfeedMoves", () => {
  // Same head start (none), so only their own results set these apart.
  const good = ["acc", "csv"];
  const weak = ["acc", "search"];
  const model = buildBackfeedModel([...invites(good, 400, 200, 80), ...invites(weak, 400, 60, 6)]);
  const nearAt = (index: number) => NOW + (3 + index * 4) * HOUR;
  const farAt = (index: number) => NOW + (10 + index) * DAY;
  const wait = (id: string, slotAt: number, path: string[], extra: Partial<BackfeedWaiting> = {}): BackfeedWaiting => ({
    id, senderId: "acc", slotAt, path, movable: true, latestAt: slotAt + BACKFEED_MAX_DELAY_DAYS * DAY, ...extra,
  });
  const rows = (arm: "control" | "treated", prefix: string, path: string[], at: (index: number) => number, count = 6) =>
    idsInArm(arm, count, prefix).map((id, index) => wait(id, at(index), path));
  // Weak leads hold the next slots, good leads wait ten days out and more.
  const queue = (nearPath = weak, farPath = good) => [
    ...rows("treated", "near", nearPath, nearAt),
    ...rows("treated", "far", farPath, farAt),
  ];
  const plan = (waiting: BackfeedWaiting[], using = model, extra: Partial<Parameters<typeof planBackfeedMoves>[0]> = {}) =>
    planBackfeedMoves({ waiting, model: using, nowMs: NOW, nearPerSender: 6, ...extra });
  // The slot every lead holds once the trades are written (swapBackfeedSlots).
  const slotsAfter = (waiting: BackfeedWaiting[], moves: BackfeedMove[]) => {
    const slots = new Map(waiting.map((row) => [row.id, row.slotAt]));
    for (const { rows: trade } of moves) {
      trade.forEach((row, index) => slots.set(row.id, trade[(index + 1) % trade.length].slotAt));
    }
    return slots;
  };

  test("gives the better lead the earlier slot, and only trades slots that already exist", () => {
    const waiting = queue();
    const moves = plan(waiting);
    expect(moves.length).toBe(6);
    const after = slotsAfter(waiting, moves);
    for (const { rows: [lead, back], confidence } of moves) {
      expect([lead.path, back.path]).toEqual([good, weak]);
      expect(after.get(lead.id)!).toBeLessThan(lead.slotAt);
      expect(confidence).toBeGreaterThanOrEqual(BACKFEED_CONFIDENCE);
    }
    // Same slots before and after is what keeps the daily cap and spacing.
    expect([...after.values()].sort()).toEqual(waiting.map((row) => row.slotAt).sort());
  });

  test("moves nobody while it is less than 75% sure, and moves them once it is", () => {
    const sureness = (accepted: number, talked: number) => {
      const using = buildBackfeedModel([...invites(good, 400, accepted, talked), ...invites(weak, 400, 116, 29)]);
      return { sure: probabilityHigher(backfeedChance(using, good), backfeedChance(using, weak)), moves: plan(queue(), using).length };
    };
    const luck = sureness(150, 40);
    expect(luck.sure).toBeGreaterThan(0.65);
    expect(luck.sure).toBeLessThan(0.75);
    expect(luck.moves).toBe(0);
    const clear = sureness(160, 48);
    expect(clear.sure).toBeGreaterThan(0.75);
    expect(clear.sure).toBeLessThan(0.9);
    expect(clear.moves).toBe(6);
  });

  test("in a new workspace a commenter goes ahead of searched leads, and an import does not", () => {
    // Nothing is known here yet. What was measured elsewhere is enough to try
    // the people who commented first.
    const none = buildBackfeedModel([]);
    expect(plan(queue(weak, ["acc", "comment"]), none).length).toBe(6);
    expect(plan(queue(weak, good), none)).toEqual([]);
  });

  test("whoever gave a reason to write goes ahead for as long as that is the better bet, and the finder looks for them just as long", () => {
    // Held to 75%, a group with bad luck at first would wait in a long line until
    // its reasons are a month old, and no result would ever say what it is worth.
    const searched = (count: number, accepted: number, talked: number) => invites(["acc", "search", "US"], count, accepted, talked);
    const goesAhead = (kind: string, history: BackfeedInvite[]) => {
      const reason = queue(["acc", "search", "US"], ["acc", kind, "US"]).map((row, index) => (index < 6 ? row : { ...row, signalAt: NOW - DAY }));
      return plan(reason, buildBackfeedModel(history)).length > 0;
    };
    // Nothing known yet, an old workspace, and ones where few talk or accept.
    for (const history of [[], searched(300, 70, 6), searched(300, 84, 1), searched(140, 13, 0)]) {
      for (const kind of ["comment", "topic", "post", "poster", "reaction", "news"]) expect(goesAhead(kind, history)).toBe(true);
    }
    const looksFor = (history: BackfeedInvite[]) => {
      const rows = backfeedKindResults(history).filter((row) => !row.country);
      return rows.find((row) => row.kind === "poster")!.chance > rows.find((row) => row.kind === "search")!.chance;
    };
    for (const [count, accepted, talked, better] of [[30, 5, 0, true], [30, 12, 3, true], [60, 4, 0, false]] as const) {
      const history = [...searched(584, 164, 10), ...invites(["acc", "poster", "US"], count, accepted, talked)];
      expect(goesAhead("poster", history)).toBe(better);
      expect(looksFor(history)).toBe(better);
    }
  });

  test("never moves a lead it leaves alone, in either direction, though that lead holds its place in line", () => {
    expect(plan([...rows("control", "near-control", weak, nearAt), ...rows("control", "far-control", good, farAt)])).toEqual([]);
    expect(plan([...rows("control", "near-control", weak, nearAt), ...rows("treated", "far", good, farAt)])).toEqual([]);
    expect(plan([...rows("treated", "near", weak, nearAt), ...rows("control", "far-control", good, farAt)])).toEqual([]);
    // Four of the next six invites are such leads, so two are left to trade.
    const front = rows("control", "front", weak, (index) => NOW + (2 + index * 0.1) * HOUR, 4);
    expect(plan([...front, ...queue()]).length).toBe(2);
  });

  test("a lead with a reason to write now is never moved back, and may be moved ahead", () => {
    // By the time a weak lead's later slot comes, what they did is old news.
    const fresh = queue().map((row, index) => (index < 6 ? { ...row, signalAt: NOW - DAY } : row));
    expect(plan(fresh)).toEqual([]);
    const commenters = queue(weak, ["acc", "comment"]).map((row, index) => (index >= 6 ? { ...row, signalAt: NOW - DAY } : row));
    expect(plan(commenters).length).toBe(6);
  });

  test("among equals the newest signal goes first", () => {
    const [near] = rows("treated", "near", weak, nearAt, 1);
    const [older, newer] = rows("treated", "far", ["acc", "comment"], farAt, 2);
    const waiting = [near, { ...older, signalAt: NOW - 20 * DAY }, { ...newer, signalAt: NOW - DAY }];
    const moves = plan(waiting, model, { nearPerSender: 1 });
    expect(moves.map((move) => move.rows[0].id)).toEqual([newer.id]);
  });

  test("the best waiting lead takes the place of the weakest one at the front", () => {
    const [mid, okay] = [["acc", "linkedin_import"], ["acc", "search", "india"]];
    const four = buildBackfeedModel([
      ...invites(good, 400, 240, 120), ...invites(okay, 400, 160, 60), ...invites(mid, 400, 100, 20), ...invites(["acc", "reaction"], 400, 20, 1),
    ]);
    const [midId, weakId] = idsInArm("treated", 2, "near");
    const [okayId, goodId] = idsInArm("treated", 2, "far");
    const moves = plan(
      [wait(midId, nearAt(0), mid), wait(weakId, nearAt(1), ["acc", "reaction"]), wait(okayId, farAt(0), okay), wait(goodId, farAt(1), good)],
      four,
      { nearPerSender: 2 },
    );
    expect(moves[0].rows.map((row) => row.id)).toEqual([goodId, weakId]);
  });

  test("a lead months down the line reaches the front through a chain, and nobody in it waits past three weeks", () => {
    // A new lead joins the end of a long line. No one may be moved back 50
    // days for it, so each of these moves back a little.
    const ids = idsInArm("treated", 4, "line");
    const days = [1, 18, 35, 50];
    const line = ids.map((id, index) => wait(id, NOW + days[index] * DAY, index === 3 ? good : weak));
    const moves = plan(line, model, { nearPerSender: 1 });
    expect(moves.map((move) => move.rows.map((row) => row.id))).toEqual([[ids[3], ids[0], ids[1], ids[2]]]);
    expect(ids.map((id) => (slotsAfter(line, moves).get(id)! - NOW) / DAY)).toEqual([18, 35, 50, 1]);
    // Without the lead in the middle the chain breaks, and nothing moves at all.
    expect(plan(line.filter((row) => row.id !== ids[1]), model, { nearPerSender: 1 })).toEqual([]);
  });

  test("the slot a lead first held decides how far back it may go, not the one it holds now", () => {
    const limit = (latestAt: number) => queue().map((row, index) => (index < 6 ? { ...row, latestAt } : row));
    expect(plan(limit(farAt(0) - 1))).toEqual([]);
    expect(plan(limit(farAt(0))).length).toBe(1);
    expect(plan(limit(farAt(5))).length).toBe(6);
  });

  test("in a line of months, people with a reason to write still go first in the third month", () => {
    // 160 days of searched leads wait, 4 invites a day, and every day 2 of the
    // 4 new leads have just commented. Each of those takes its whole wait from
    // the leads it passes. At three weeks each, these ran out in two months.
    const perDay = 4;
    const join = (id: string, place: number, day: number, extra: Partial<BackfeedWaiting> = {}) => {
      const slotAt = NOW + Math.floor(place / perDay) * DAY + (2 + (place % perDay)) * HOUR;
      return wait(id, slotAt, weak, { latestAt: latestSlot(slotAt, NOW + day * DAY), ...extra });
    };
    let line = Array.from({ length: 160 * perDay }, (_, place) => join(`old-${place}`, place, 0));
    const waited: number[] = [];
    for (let day = 0; day < 90; day += 1) {
      const nowMs = NOW + day * DAY;
      for (let index = 0; index < perDay; index += 1) {
        const place = (160 + day) * perDay + index;
        line.push(join(`new-${place}`, place, day, index < 2 ? { path: ["acc", "comment"], signalAt: nowMs } : {}));
      }
      const slots = slotsAfter(line, plan(line, buildBackfeedModel([]), { nowMs, nearPerSender: 2 * perDay }));
      line = line.map((row) => ({ ...row, slotAt: slots.get(row.id)! }));
      if (day >= 60) {
        for (const row of line) {
          if (row.signalAt && row.signalAt >= NOW + 60 * DAY && row.slotAt < nowMs + DAY) waited.push(nowMs - row.signalAt);
        }
      }
      line = line.filter((row) => row.slotAt >= nowMs + DAY);
    }
    // All of them, apart from the one in five that keeps its place.
    expect(waited.length).toBeGreaterThan(0.75 * 2 * 30);
    expect(Math.max(...waited)).toBeLessThanOrEqual(2 * DAY);
  }, 30_000);

  test("a trade needs every lead in it to be sendable at the time it would get", () => {
    const waiting = queue();
    const isNear = new Set(waiting.slice(0, 6).map((row) => row.id));
    // The good leads' campaign cannot send at the near slots.
    expect(plan(waiting, model, { canTake: (row, slotAt) => isNear.has(row.id) || slotAt > NOW + 5 * DAY })).toEqual([]);
    // The weak leads' campaign cannot send at the far slots.
    expect(plan(waiting, model, { canTake: (row, slotAt) => !isNear.has(row.id) || slotAt <= NOW + 5 * DAY })).toEqual([]);
  });

  test("never trades slots between two LinkedIn accounts: each has its own daily cap", () => {
    expect(plan(queue().map((row, index) => (index >= 6 ? { ...row, senderId: "other" } : row)))).toEqual([]);
  });

  test("leaves alone a row that is due within the hour or must keep its slot", () => {
    // The tick may be sending it already.
    const due = (ms: number) => [wait(idsInArm("treated", 1, "near")[0], NOW + ms, weak), ...queue().slice(6)];
    expect(plan(due(HOUR), model, { nearPerSender: 1 })).toEqual([]);
    expect(plan(due(HOUR + 1), model, { nearPerSender: 1 }).length).toBe(1);
    expect(plan(queue().map((row, index) => (index < 6 ? { ...row, movable: false } : row)))).toEqual([]);
    expect(plan(queue().map((row, index) => (index >= 6 ? { ...row, movable: false } : row)))).toEqual([]);
  });

  test("place in line comes from the slot time, not from the order the rows were loaded in", () => {
    const pairs = (waiting: BackfeedWaiting[]) => plan(waiting).map((move) => move.rows.map((row) => row.id));
    expect(pairs(queue().reverse())).toEqual(pairs(queue()));
  });

  test("whatever the queue looks like, no slot is invented or lost and no promise to a lead is broken", () => {
    const random = randomFrom(20261224);
    const pick = <T,>(values: T[]) => values[Math.floor(random() * values.length)];
    let traded = 0;
    let chains = 0;
    for (let round = 0; round < 150; round += 1) {
      const waiting = Array.from({ length: 60 }, (_, index) => {
        const senderId = pick(["acc", "other"]);
        const kind = pick(["search", "csv", "comment"]);
        const slotAt = NOW + Math.floor(random() * 70 * DAY);
        return wait(`r${round}-${index}`, slotAt, [senderId, kind], {
          senderId,
          movable: random() > 0.1,
          latestAt: slotAt + (21 - Math.floor(random() * 15)) * DAY,
          ...(kind === "comment" ? { signalAt: NOW - Math.floor(random() * 30) * DAY } : {}),
        });
      });
      const using = buildBackfeedModel(
        ["acc", "other"].flatMap((sender) =>
          ["search", "csv", "comment"].flatMap((kind) => {
            const accepted = Math.floor(random() * 200);
            return invites([sender, kind], 200, accepted, Math.floor(random() * accepted));
          }),
        ),
      );
      const canTake = (row: BackfeedWaiting, slotAt: number) => (row.id.length + Math.floor(slotAt / DAY)) % 5 !== 0;
      const moves = plan(waiting, using, { canTake, nearPerSender: 5 });
      const moved = moves.flatMap((move) => move.rows);
      expect(new Set(moved).size).toBe(moved.length);
      const after = slotsAfter(waiting, moves);
      expect([...after.values()].sort()).toEqual(waiting.map((row) => row.slotAt).sort());
      for (const move of moves) {
        traded += 1;
        if (move.rows.length > 2) chains += 1;
        expect(new Set(move.rows.map((row) => row.senderId)).size).toBe(1);
        const [lead, ...back] = move.rows;
        expect(after.get(lead.id)!).toBeLessThan(lead.slotAt);
        for (const row of move.rows) {
          expect(backfeedArm(row.id)).toBe("treated");
          expect(row.movable).toBe(true);
          expect(canTake(row, after.get(row.id)!)).toBe(true);
        }
        for (const row of back) {
          expect(row.signalAt).toBeUndefined();
          expect(after.get(row.id)!).toBeLessThanOrEqual(row.latestAt);
          const [better, worse] = [backfeedChance(using, lead.path), backfeedChance(using, row.path)];
          expect(better.mean).toBeGreaterThan(worse.mean);
          if (!lead.signalAt) expect(probabilityHigher(better, worse)).toBeGreaterThanOrEqual(BACKFEED_CONFIDENCE);
        }
      }
    }
    // The checks above mean nothing on an empty plan.
    expect(traded).toBeGreaterThan(150);
    expect(chains).toBeGreaterThan(20);
  });
});

describe("day after day", () => {
  // A line of 400 leads of two kinds, ten invites a day, one daily run. Backfeed
  // starts with no history and learns only from what comes back.
  function run(rates: Record<string, { accept: number; talk: number }>, seed: number, days = 38) {
    const random = randomFrom(seed);
    // The first numbers of neighbouring seeds are alike.
    for (let index = 0; index < 20; index += 1) random();
    const kinds = Object.keys(rates);
    const nearPerSender = 20;
    let line = Array.from({ length: 400 }, (_, index): BackfeedWaiting => {
      const slotAt = NOW + Math.floor(index / 10) * DAY + (2 + (index % 10)) * HOUR;
      return {
        id: `s${seed}-${index}`, senderId: "acc", slotAt, path: ["acc", kinds[Math.floor(random() * kinds.length)]],
        movable: true, latestAt: slotAt + BACKFEED_MAX_DELAY_DAYS * DAY,
      };
    });
    const firstDay = new Map(line.map((row) => [row.id, Math.floor((row.slotAt - NOW) / DAY)]));
    const sent: (BackfeedInvite & { day: number })[] = [];
    const movesPerDay: number[] = [];
    // Leads that were moved ahead one day and back another.
    const wentAhead = new Map<string, boolean>();
    let undecided = 0;
    for (let day = 0; day < days; day += 1) {
      const nowMs = NOW + day * DAY;
      const known = sent.map((invite) => ({ ...invite, waitedDays: day - invite.day }));
      const moves = planBackfeedMoves({ waiting: line, model: buildBackfeedModel(known), nowMs, nearPerSender });
      movesPerDay.push(moves.length);
      const slots = new Map<string, number>();
      for (const { rows } of moves) {
        rows.forEach((row, index) => {
          slots.set(row.id, rows[(index + 1) % rows.length].slotAt);
          if (wentAhead.has(row.id) && wentAhead.get(row.id) !== (index === 0)) undecided += 1;
          wentAhead.set(row.id, index === 0);
        });
      }
      line = line.map((row) => ({ ...row, slotAt: slots.get(row.id) ?? row.slotAt }));
      for (const row of line.filter((item) => item.slotAt < nowMs + DAY)) {
        const { accept, talk } = rates[row.path[1]];
        const accepted = random() < accept;
        sent.push({
          id: row.id, leadId: row.id, sentAt: row.slotAt, waitedDays: 0, path: row.path, day,
          accepted, replied: accepted && random() < talk, interested: false, negative: false, meeting: false,
        });
      }
      line = line.filter((row) => row.slotAt >= nowMs + DAY);
    }
    // How many days earlier than planned a ranked lead of this kind went out.
    const gained = (kind: string) => {
      const mine = sent.filter((row) => row.path[1] === kind && backfeedArm(row.id) === "treated");
      return mine.reduce((sum, row) => sum + firstDay.get(row.id)! - row.day, 0) / mine.length;
    };
    return { gained, movesPerDay, undecided, sent, firstDay };
  }

  test("as answers come in, the kind that talks ends up ahead of the kind that does not", () => {
    for (const seed of [1, 2, 3]) {
      const { gained, sent, firstDay } = run({ csv: { accept: 0.5, talk: 0.5 }, search: { accept: 0.15, talk: 0.1 } }, seed);
      expect(gained("csv")).toBeGreaterThan(2);
      expect(gained("search")).toBeLessThan(0);
      // The leads it leaves alone went out on the day they always had.
      for (const row of sent) if (backfeedArm(row.id) === "control") expect(row.day).toBe(firstDay.get(row.id)!);
    }
  });

  test("a head start that turns out wrong is given up", () => {
    // Commenters start ahead, but here they hardly talk and searched leads do.
    for (const seed of [1, 2, 3]) {
      const { movesPerDay, gained } = run({ comment: { accept: 0.15, talk: 0.05 }, search: { accept: 0.5, talk: 0.5 } }, seed);
      expect(movesPerDay[0]).toBeGreaterThan(0);
      expect(gained("search")).toBeGreaterThan(gained("comment") + 2);
    }
  });

  test("when two kinds do equally well the line settles, and no lead is sent ahead one day and back the next", () => {
    // A lucky first week can still put one kind ahead: that costs nothing here,
    // and it must wear off instead of going on for good.
    const same = { accept: 0.3, talk: 0.3 };
    const total = (moves: number[]) => moves.reduce((sum, count) => sum + count, 0);
    const equal = [1, 2, 3, 4, 5, 6, 7, 8].map((seed) => run({ csv: same, search: same }, seed));
    const different = run({ csv: { accept: 0.5, talk: 0.5 }, search: { accept: 0.15, talk: 0.1 } }, 1);
    expect(equal.map((result) => result.undecided)).toEqual(equal.map(() => 0));
    expect(total(equal.map((result) => total(result.movesPerDay))) / equal.length).toBeLessThan(total(different.movesPerDay) / 2);
  }, 30_000);
});

describe("crowdedInvites", () => {
  const dayOf = (ms: number) => iso(ms).slice(0, 10);
  const at = (hours: number, id: string, senderId = "acc") => ({ id, senderId, slotAt: NOW + hours * HOUR });
  const crowded = (waiting: ReturnType<typeof at>[], sentToday = 0) =>
    [...crowdedInvites({ waiting, nowMs: NOW, dayOf, dailyLimit: 2, sentToday: new Map([["acc", sentToday]]) })].sort();

  test("the invites past a day's limit will be re-planned, so nobody may be moved into their place", () => {
    // 09:00 now, so +20 and later is tomorrow.
    expect(crowded([at(3, "c"), at(1, "a"), at(2, "b"), at(20, "d")])).toEqual(["c"]);
  });

  test("what an account has sent today counts against today and not against tomorrow", () => {
    expect(crowded([at(1, "a"), at(2, "b"), at(20, "c"), at(21, "d")], 1)).toEqual(["b"]);
  });

  test("an overdue invite uses up today, not the day it was planned for", () => {
    expect(crowded([at(-30, "late"), at(1, "a"), at(2, "b")])).toEqual(["b"]);
  });

  test("two invites closer than five minutes cannot both go out on time, and each account has its own count", () => {
    expect(crowded([at(1, "a"), at(1 + 4 / 60, "b")])).toEqual(["b"]);
    expect(crowded([at(1, "a"), at(1 + 5 / 60, "b")])).toEqual([]);
    expect(crowded([at(1, "a"), at(1, "b", "other"), at(2, "c"), at(2, "d", "other")])).toEqual([]);
  });
});

describe("backfeedInvites", () => {
  const ago = (days: number) => iso(NOW - days * DAY);
  type HistoryLead = Parameters<typeof backfeedInvites>[0]["leads"] extends Map<string, infer L> ? L : never;
  const lead: HistoryLead = { outreachStatus: "invited", signalType: "profile_search", signalSource: "", leadReason: "", location: "" };
  const row = (id: string, daysAgo: number, extra: Partial<BackfeedHistoryRow> = {}): BackfeedHistoryRow => ({
    id, leadId: id, senderId: "acc", senderConnected: true, status: "connection_sent",
    connectionSentAt: ago(daysAgo), updatedAt: ago(daysAgo), ...extra,
  });
  const build = (rows: BackfeedHistoryRow[], leads: Record<string, Partial<HistoryLead>> = {}) =>
    backfeedInvites({
      rows,
      leads: new Map(rows.map((item) => [item.leadId, { ...lead, ...leads[item.leadId] }])),
      threads: new Map(),
      nowMs: NOW,
    });

  test("learns from every invite of the last 150 days, open ones included, oldest first", () => {
    // Waiting for a final answer first lost more than half of them, and the
    // ones left over looked accepted far too often.
    const { invites: counted } = build([row("today", 0), row("open", 5), row("oldest", 149), row("too-old", 151), row("future", -1)]);
    expect(counted.map((invite) => invite.id)).toEqual(["oldest", "open", "today"]);
    expect(counted.map((invite) => invite.waitedDays)).toEqual([149, 5, 0]);
    expect(counted.every((invite) => !invite.accepted)).toBe(true);
  });

  test("silence counts only for as long as someone was watching for an answer", () => {
    const { invites: counted } = build([
      // Given up on three weeks in: nobody looked after that.
      row("closed", 100, { status: "stopped", updatedAt: ago(79) }),
      // This account has been disconnected since its last invite at the latest.
      row("lost", 60, { senderId: "gone", senderConnected: false }),
      row("lost-last", 50, { senderId: "gone", senderConnected: false }),
      row("unreadable", 40, { status: "stopped", updatedAt: "" }),
    ]);
    expect(counted.map((invite) => [invite.id, invite.waitedDays])).toEqual([
      ["closed", 21], ["lost", 10], ["lost-last", 0], ["unreadable", 0],
    ]);
  });

  test("a second invite to the same person is left out: the answer belongs to the lead and would count twice", () => {
    const result = build([row("first", 60), { ...row("second", 40), leadId: "first" }]);
    expect(result.invites.map((invite) => invite.id)).toEqual(["first"]);
    expect(result.leftOut).toEqual({ duplicate: 1, missingLead: 0 });
  });

  test("an invite whose lead is gone is counted as left out, not guessed", () => {
    const result = backfeedInvites({ rows: [row("deleted", 30)], leads: new Map(), threads: new Map(), nowMs: NOW });
    expect(result).toEqual({ invites: [], leftOut: { duplicate: 0, missingLead: 1 } });
  });

  test("an invite is judged by what the lead was on the day it went out, not by what they are today", () => {
    const commented = { signalType: "post_comment" as const, signalObservedAt: ago(60) };
    const { invites: counted } = build([row("in-time", 50), row("too-late", 20)], { "in-time": commented, "too-late": commented });
    expect(counted.map((invite) => invite.path)).toEqual([["acc", "comment"], ["acc", "search"]]);
  });

  test("reads the reply from the lead's thread, since the status fields can forget it", () => {
    const thread = {
      messages: [{ id: "m", direction: "inbound" as const, senderName: "x", body: "x", createdAt: ago(40) }],
      replyIntent: "hot" as const, replyIntentConfidence: 0.9, replyIntentAt: ago(39),
    };
    const result = backfeedInvites({
      rows: [row("keen", 50, { status: "connected" })], leads: new Map([["keen", lead]]), threads: new Map([["keen", thread]]), nowMs: NOW,
    });
    expect(result.invites[0]).toMatchObject({ accepted: true, replied: true, interested: true });
  });
});

describe("backfeedKindResults", () => {
  test("shows a country on its own from 20 invites on, and every kind from the first", () => {
    const rows = backfeedKindResults([
      ...invites(["acc", "search", "india"], 20, 8, 4), ...invites(["acc", "search", "germany"], 19, 2, 1),
      ...invites(["acc", "comment"], 1, 1, 1),
    ]);
    expect(rows.map((item) => [item.kind, item.country, item.invites])).toContainEqual(["search", undefined, 39]);
    expect(rows.map((item) => [item.kind, item.country, item.invites])).toContainEqual(["search", "india", 20]);
    expect(rows.map((item) => [item.kind, item.country, item.invites])).toContainEqual(["comment", undefined, 1]);
    expect(rows).toHaveLength(3);
  });

  test("adds all accounts of the workspace together, and counts only accepted people who did not refuse", () => {
    const [row, ...rest] = backfeedKindResults([
      ...invites(["one", "search"], 30, 10, 6), ...invites(["two", "search"], 10, 5, 3, { negative: true }),
      // Wrote without being connected: talking is counted among accepts only.
      ...invites(["two", "search"], 1, 0, 1),
    ]);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ kind: "search", invites: 41, accepted: 15, talked: 6 });
  });

  test("lists the kind most likely to talk first", () => {
    const rows = backfeedKindResults([...invites(["acc", "search"], 300, 40, 4), ...invites(["acc", "csv"], 300, 150, 60)]);
    expect(rows.map((item) => item.kind)).toEqual(["csv", "search"]);
    expect(rows[0].chance).toBeGreaterThan(rows[1].chance);
  });
});

describe("backfeedHeldReason", () => {
  const base = {
    enrollment: { nextActionAt: iso(NOW + 3 * HOUR) },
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
    nowMs: NOW,
  };
  type Input = Parameters<typeof backfeedHeldReason>[0];
  const reason = (change: Partial<Input> = {}) => backfeedHeldReason({ ...base, ...change } as Input);
  const row = (change: Partial<Input["enrollment"]>) => reason({ enrollment: { ...base.enrollment, ...change } });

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
    expect(row({ pendingAction: { kind: "connection", stepIndex: 0, startedAt: "x" } })).toBe("mid-send");
    expect(row({ inviteCooldownParkedAt: "2026-12-23T00:00:00.000Z" })).not.toBe("");
  });

  test("a person blocked in Settings keeps their slot: Settings beat every agent", () => {
    const exclusions = buildExclusionKeys([{ kind: "company", key: companyExclusionKey("Analytical Engines") }]);
    expect(reason({ exclusions })).toBe("blocked in Settings");
  });

  test("a row that just failed keeps its slot, since its time is a retry date", () => {
    const failed = { lastError: "LinkedIn refused this invite." };
    expect(row(failed)).toBe("failed");
    // The text stays on the row until the invite goes out. More than a day
    // ahead the row has a planned slot again and may trade.
    expect(row({ ...failed, nextActionAt: iso(NOW + DAY) })).toBe("failed");
    expect(row({ ...failed, nextActionAt: iso(NOW + DAY + 1) })).toBe("");
    // Left on healthy rows after a reconnect until each one is sent. Holding
    // those froze a whole queue of 7,797 invites.
    expect(row({ lastError: MISSING_ACCOUNT_ERROR })).toBe("");
  });
});

describe("compareBackfeedArms", () => {
  // `count` answered invites on one side, the first `hits` accepted.
  const arm = (side: "control" | "treated", count: number, hits: number, extra: Partial<BackfeedInvite> = {}, prefix = "") =>
    idsInArm(side, count, `${prefix}${side}`).map((id, index): BackfeedInvite => ({
      id,
      leadId: id,
      sentAt: NOW - 30 * DAY,
      waitedDays: 30,
      path: ["acc", "search"],
      accepted: index < hits,
      replied: false,
      interested: false,
      negative: false,
      meeting: false,
      ...extra,
    }));
  const since = NOW - 60 * DAY;
  const compare = (rows: BackfeedInvite[], sinceMs = since, nowMs = NOW) => compareBackfeedArms(rows, sinceMs, nowMs)!;

  test("says nothing until both sides have enough answered invites", () => {
    const result = compare([...arm("treated", 200, 0), ...arm("control", BACKFEED_ARM_MIN_INVITES - 1, 40)]);
    expect(result).toMatchObject({ sure: null, worse: "" });
    expect(result.control.invites).toBe(49);
  });

  test("counts only invites sent since Backfeed began acting, or old results would decide a new run", () => {
    const before = arm("treated", 300, 0, { sentAt: since - DAY }, "old-");
    const result = compare([...before, ...arm("treated", 100, 40), ...arm("control", 100, 30)]);
    expect(result.treated).toMatchObject({ invites: 100, accepted: 40 });
    expect(result.worse).toBe("");
  });

  test("the ranked side accepting clearly less stops Backfeed, and accepting more does not", () => {
    const worse = compare([...arm("treated", 200, 40), ...arm("control", 200, 70)]);
    expect(worse.worse).toBe("accepted");
    const better = compare([...arm("treated", 200, 70), ...arm("control", 200, 40)]);
    expect(better.worse).toBe("");
    expect(better.sure ?? 0).toBeGreaterThan(0.99);
  });

  test("a small gap is not a reason to stop: it has to be clearly worse", () => {
    const result = compare([...arm("treated", 200, 56), ...arm("control", 200, 62)]);
    expect(result.worse).toBe("");
  });

  test("a gap that would be sure enough for a trade is not enough to stop for good", () => {
    // 20% against 31% on 200 each is 99.4% sure. The sides are compared every
    // day and one "worse" is final, so over a year of looks that level stops
    // most workspaces where nothing is wrong.
    const accepted = compare([...arm("treated", 200, 40), ...arm("control", 200, 62)]);
    expect(1 - (accepted.sure ?? 1)).toBeGreaterThan(0.99);
    expect(accepted.worse).toBe("");
    const keen = { replied: true, interested: true };
    const interested = compare(
      [
        ...arm("treated", 186, 46), ...arm("treated", 14, 14, keen, "keen-"),
        ...arm("control", 170, 30), ...arm("control", 30, 30, keen, "keen-"),
      ],
    );
    expect(interested.worse).toBe("");
    const cross = { replied: true, negative: true };
    const negative = compare(
      [
        ...arm("treated", 185, 45), ...arm("treated", 15, 15, cross, "cross-"),
        ...arm("control", 195, 55), ...arm("control", 5, 5, cross, "cross-"),
      ],
    );
    expect(negative.worse).toBe("");
  });

  test("looking every day does not stop workspaces where ranking changes nothing", () => {
    // 100 workspaces whose two sides accept and reply alike, compared once a
    // day for as long as a comparison lasts. At the level used for trades most
    // of them would stop themselves.
    const random = randomFrom(20261224);
    let stopped = 0;
    for (let workspace = 0; workspace < 100; workspace += 1) {
      const sent: BackfeedInvite[] = [];
      for (let day = 0; day < BACKFEED_HISTORY_DAYS; day += 1) {
        for (let slot = 0; slot < 12; slot += 1) {
          const id = `w${workspace}-${day}-${slot}`;
          const accepted = random() < 0.25;
          const reply = accepted ? random() : 1;
          sent.push({
            id, leadId: id, sentAt: since + day * DAY + slot, waitedDays: 30, path: ["acc", "search"],
            accepted, replied: reply < 0.3, interested: reply < 0.08, negative: reply >= 0.08 && reply < 0.12, meeting: false,
          });
        }
        if (compare(sent, since, since + day * DAY).worse) {
          stopped += 1;
          break;
        }
      }
    }
    expect(stopped).toBeLessThan(5);
  }, 30_000);

  test("compares only invites that all had three weeks to answer", () => {
    const at = (days: number) => compare([...arm("treated", 60, 20, { sentAt: NOW - days * DAY }), ...arm("control", 60, 20)]);
    expect(at(21).treated.invites).toBe(60);
    expect(at(20).treated.invites).toBe(0);
  });

  test("the comparison ends when its first weeks are no longer loaded", () => {
    // The ranked side sent its best leads first. Without those weeks it would
    // look worse than it is, and Backfeed would stop itself for nothing.
    const rows = [...arm("treated", 200, 0), ...arm("control", 200, 100)];
    expect(compareBackfeedArms(rows, NOW - BACKFEED_HISTORY_DAYS * DAY, NOW)?.worse).toBe("accepted");
    expect(compareBackfeedArms(rows, NOW - BACKFEED_HISTORY_DAYS * DAY - 1, NOW)).toBeNull();
  });

  test("gives a verdict once both sides have 50 answered invites, not much later", () => {
    // A workspace sending 10 invites a day gets there about a month after the
    // first trade. A higher minimum would leave real harm unseen for longer.
    expect(compare([...arm("treated", 60, 20), ...arm("control", 60, 20)]).sure).toBeCloseTo(0.5, 5);
    expect(compare([...arm("treated", 60, 2), ...arm("control", 60, 30)]).worse).toBe("accepted");
  });

  test("four complaints do not stop it, even when every accepted lead complained", () => {
    const cross = { replied: true, negative: true };
    const few = (complaints: number) =>
      compare(
        [
          ...arm("treated", 60 - complaints, 0), ...arm("treated", complaints, complaints, cross, "cross-"),
          ...arm("control", 60, 10),
        ],
      ).worse;
    expect(few(4)).toBe("");
    expect(few(5)).toBe("negative");
  });

  test("complaints are measured against accepted invites: the side that accepts more is not stopped for being accepted", () => {
    // Both sides draw a complaint from 1 in 5 of the people who accept. Per
    // invite the ranked side has four times as many.
    const cross = { replied: true, negative: true };
    const result = compare(
      [
        ...arm("treated", 360, 160), ...arm("treated", 40, 40, cross, "cross-"),
        ...arm("control", 390, 40), ...arm("control", 10, 10, cross, "cross-"),
      ],
    );
    expect(result.treated).toMatchObject({ accepted: 200, negative: 40 });
    expect(result.worse).toBe("");
  });

  test("more accepts with clearly fewer interested replies or more complaints still stops it", () => {
    const keen = { replied: true, interested: true };
    const fewerInterested = compare(
      [
        ...arm("treated", 200, 80), ...arm("control", 170, 30),
        ...arm("control", 30, 30, keen, "keen-"),
      ],
    );
    expect(fewerInterested.worse).toBe("interested");
    const cross = { replied: true, negative: true };
    const moreNegative = compare(
      [
        ...arm("treated", 170, 50), ...arm("treated", 30, 30, cross, "cross-"),
        ...arm("control", 200, 60),
      ],
    );
    expect(moreNegative.worse).toBe("negative");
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

test("a lead is moved back three weeks at most, or its own wait again in a longer line, never without an end", () => {
  expect(BACKFEED_MAX_DELAY_DAYS).toBe(21);
  expect(latestSlot(NOW + 5 * DAY, NOW)).toBe(NOW + 26 * DAY);
  expect(latestSlot(NOW + 100 * DAY, NOW)).toBe(NOW + 200 * DAY);
  // Without a day it joined, the shorter limit holds.
  expect(latestSlot(NOW + 100 * DAY, NaN)).toBe(NOW + 121 * DAY);
});
