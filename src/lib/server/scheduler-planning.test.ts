import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  acceptsInvite, account, advance, agent, campaign, change, DAY, hooks, HOUR, iso, lead, linkedin, loadScheduler, memberId, MINUTE, MONDAY,
  now, ownAccountId, refused, remove, rowOf, rows, seed, startWorld, stored, tick, workspace,
} from "./test-scheduler";
import type { Campaign, CampaignEnrollment, Lead } from "./types";

await loadScheduler();
const data = await import("./data");
const { planSendSchedule } = await import("./send-schedule");

beforeEach(() => startWorld());

// The clock stands at 10:00, in the workspace's zone too.
const MIDNIGHT = -10 * HOUR;
const RESEND_REFUSED = "LinkedIn says a recent invite to this person is still active or was just withdrawn.";

const day = (time: string | number) => new Date(time).toISOString().slice(0, 10);
const today = (ahead = 0) => day(MONDAY + ahead * DAY);

function count(days: string[]) {
  const counts: Record<string, number> = {};
  for (const key of days) counts[key] = (counts[key] ?? 0) + 1;
  return counts;
}

// Invites that wait in line, booked as the planner books them: `perDay` on each
// day, six minutes apart from midnight. Ids end in a letter, because the test
// LinkedIn fills them up with zeros.
function queue(
  id: string,
  size: number,
  { perDay, from = 1, name = "p", row = {}, extra = {} }: {
    perDay: number; from?: number; name?: string; row?: Partial<CampaignEnrollment>; extra?: Partial<Lead>;
  },
) {
  return Array.from({ length: size }, (_, index) => {
    const person = `${name}${String(index).padStart(4, "0")}x`;
    const at = MIDNIGHT + (from + Math.floor(index / perDay)) * DAY + (index % perDay) * 6 * MINUTE;
    lead(person, id, { nextActionAt: iso(at), ...row }, extra);
    return person;
  });
}

const waiting = () =>
  rows<CampaignEnrollment>("campaignEnrollments")
    .filter((row) => row.status === "queued" && !row.pausedDeferredAt)
    .sort((a, b) => a.nextActionAt.localeCompare(b.nextActionAt));
const waitingPerDay = () => count(waiting().map((row) => day(row.nextActionAt)));
const marked = () => rows<CampaignEnrollment>("campaignEnrollments").filter((row) => row.pausedDeferredAt);
const daysOf = (id: string, people: string[]) => people.map((person) => day(rowOf(id, person).nextActionAt));
const times = (id: string, people: string[]) => people.map((person) => rowOf(id, person).nextActionAt);
const invited = (from = "sender") =>
  linkedin.invites.filter((invite) => invite.account === ownAccountId(from)).map((invite) => invite.to);
const invitesPerDay = () => Object.values(count(linkedin.invites.map((invite) => day(invite.at))));

function expectSpacedOut(list: CampaignEnrollment[]) {
  const at = list.map((row) => Date.parse(row.nextActionAt)).sort((a, b) => a - b);
  for (let index = 1; index < at.length; index += 1) expect(at[index] - at[index - 1]).toBeGreaterThanOrEqual(6 * MINUTE);
}

// Enrolls a lead that was just found and returns the day of their invite.
async function find(id: string, campaignId: string, extra: Partial<Lead> = {}) {
  lead(id, campaignId, {}, extra);
  remove("campaignEnrollments", `${campaignId}-${id}`);
  const found = stored<Campaign>("campaigns", campaignId)!;
  await data.enrollNewLeadsInCampaign(found.workspaceId, found);
  return day(rowOf(campaignId, id).nextActionAt);
}

async function runFor(duration: number) {
  for (const end = now() + duration; now() < end; advance(10 * MINUTE)) await tick();
}

describe("free places in the queue", () => {
  test("a raised daily limit reaches the people who already wait, in their order", async () => {
    workspace("w", { settings: { dailyInviteLimit: 2 } });
    account("sender", "w");
    campaign("c", "w");
    const people = queue("c", 12, { perDay: 2 });

    await data.updateWorkspaceSettings("w", { dailyInviteLimit: 4 });
    await runFor(3 * DAY - 10 * HOUR);

    expect(invitesPerDay()).toEqual([4, 4, 4]);
    expect(invited()).toEqual(people.map(memberId));
  });

  test("one free place moves one person a day up and leaves everybody else where they are", async () => {
    workspace("w", { settings: { dailyInviteLimit: 5 } });
    account("sender", "w");
    campaign("c", "w");
    const people = queue("c", 50, { perDay: 5, from: 0 });
    // Today's five are sent, and somebody on the third day has gone.
    for (const person of people.slice(0, 5)) change("campaignEnrollments", `c-${person}`, { status: "connection_sent", nextActionAt: iso(20 * DAY) });
    seed("usageDays", `sender-sender-${today()}`, { invites: 5 });
    change("campaignEnrollments", `c-${people[12]}`, { status: "stopped" });
    const before = new Map(waiting().map((row) => [row.id, row]));

    expect(await data.bringQueuedInvitesForward("w")).toBe(7);

    // The first person of each later day, one day earlier.
    const moved = [15, 20, 25, 30, 35, 40, 45].map((index) => `c-${people[index]}`);
    for (const row of waiting()) {
      const old = before.get(row.id)!;
      if (moved.includes(row.id)) expect(day(row.nextActionAt)).toBe(day(Date.parse(old.nextActionAt) - DAY));
      else expect(row).toEqual(old);
    }
    expect(Object.values(waitingPerDay())).toEqual([5, 5, 5, 5, 5, 5, 5, 5, 4]);
    expectSpacedOut(waiting());
    // Nothing is left to do.
    expect(await data.bringQueuedInvitesForward("w")).toBe(0);
  });

  test("a wider send window reaches the people who waited for office hours", async () => {
    startWorld(MONDAY - 3 * DAY);
    workspace("w", { settings: { dailyInviteLimit: 3 } });
    account("sender", "w");
    campaign("c", "w", { sendWindow: "business" });
    // Friday morning. Today's three went out, the others wait for Monday to Wednesday at nine.
    seed("usageDays", `sender-sender-${today(-3)}`, { invites: 3 });
    const people = queue("c", 9, { perDay: 3, from: 3 });
    for (const person of people) change("campaignEnrollments", `c-${person}`, { nextActionAt: new Date(Date.parse(rowOf("c", person).nextActionAt) + 9 * HOUR).toISOString() });

    await data.updateCampaign("w", "c", { sendWindow: "always" });
    await tick();

    expect(waitingPerDay()).toEqual({ [today(-2)]: 3, [today(-1)]: 3, [today()]: 3 });
    expect(waiting().map((row) => row.id)).toEqual(people.map((person) => `c-${person}`));
  });

  test("a wider send window reaches the messages that waited for office hours too", async () => {
    startWorld(MONDAY - 3 * DAY);
    workspace("w");
    account("sender", "w");
    agent("a", "w");
    campaign("c", "w", { groupId: "group-a", sendWindow: "business" });
    // Accepted on Friday evening, so the first message waits for Monday at nine.
    lead("ada", "c", { status: "connected", currentStepIndex: 2, updatedAt: iso(-HOUR), nextActionAt: iso(3 * DAY) }, { outreachStatus: "connected" });

    expect(await data.setSendWindowForGroup("w", "group-a", "always")).toBe(1);

    expect(rowOf("c", "ada").nextActionAt < iso(HOUR)).toBe(true);
  });

  test("campaigns that share an account keep their own hours, on each person's own clock", async () => {
    workspace("w", { settings: { dailyInviteLimit: 4 } });
    account("sender", "w");
    campaign("day", "w", { sendWindow: "business" });
    campaign("night", "w");
    queue("day", 2, { perDay: 2, from: 5, name: "d", extra: { location: "New York, New York, United States" } });
    queue("night", 2, { perDay: 2, from: 6, name: "n" });

    expect(await data.bringQueuedInvitesForward("w")).toBe(4);

    // Nine in New York is 14:00 here.
    expect(times("day", ["d0000x", "d0001x"])).toEqual([iso(4 * HOUR), iso(4 * HOUR + 6 * MINUTE)]);
    expect(times("night", ["n0000x", "n0001x"])).toEqual([iso(), iso(6 * MINUTE)]);
  });

  test("a person whose invite was refused or failed keeps waiting for that reason", async () => {
    workspace("w", { settings: { dailyInviteLimit: 10 } });
    account("sender", "w");
    campaign("c", "w");
    lead("resend", "c", { nextActionAt: iso(20 * DAY), lastError: RESEND_REFUSED });
    lead("retry", "c", { nextActionAt: iso(26 * HOUR), lastError: "LinkedIn request failed: 500", retryCount: 5 });
    lead("breaker", "c", { nextActionAt: iso(2 * DAY), inviteCooldownParkedAt: iso(-HOUR) });
    lead("sending", "c", { nextActionAt: iso(2 * DAY), pendingAction: { kind: "connection", stepIndex: 0, startedAt: iso() } });
    // The limit this text is about was over long ago. Its new place is months away.
    lead("limited", "c", { nextActionAt: iso(100 * DAY), lastError: "LinkedIn request failed: 429" });
    const before = times("c", ["resend", "retry", "breaker", "sending"]);

    expect(await data.bringQueuedInvitesForward("w")).toBe(1);

    expect(times("c", ["resend", "retry", "breaker", "sending"])).toEqual(before);
    expect(day(rowOf("c", "limited").nextActionAt)).toBe(today());
  });

  test("nobody moves into the time LinkedIn makes the account wait", async () => {
    workspace("w", { settings: { dailyInviteLimit: 2 } });
    account("sender", "w");
    campaign("c", "w");
    const people = queue("c", 6, { perDay: 2 });
    for (const [index, person] of people.entries()) change("campaignEnrollments", `c-${person}`, { nextActionAt: iso((4 + index) * DAY) });
    await data.setInviteCooldown("w", "sender", iso(3 * DAY));

    await data.bringQueuedInvitesForward("w");

    expect(waitingPerDay()).toEqual({ [today(3)]: 2, [today(4)]: 2, [today(5)]: 2 });
    for (const time of times("c", people)) expect(time >= iso(3 * DAY)).toBe(true);
  });

  test("nobody is moved up for an account that is not connected", async () => {
    workspace("w");
    account("sender", "w", { status: "disconnected" });
    account("other", "w");
    campaign("c", "w", { linkedInAccountId: "sender" });
    const people = queue("c", 4, { perDay: 1, from: 3 });
    const before = times("c", people);

    expect(await data.bringQueuedInvitesForward("w")).toBe(0);
    expect(times("c", people)).toEqual(before);
  });

  test("every account of a rotation fills its own days up to the limit", async () => {
    workspace("w", { settings: { dailyInviteLimit: 3 } });
    account("sender", "w");
    account("second", "w");
    campaign("c", "w", { linkedInAccountId: "sender", senderAccountIds: ["sender", "second"] });
    const first = queue("c", 9, { perDay: 3, from: 4, name: "a", row: { linkedInAccountId: "sender" } });
    const second = queue("c", 9, { perDay: 3, from: 2, name: "b", row: { linkedInAccountId: "second" } });

    await runFor(3 * DAY - 10 * HOUR);

    expect(invited("sender")).toEqual(first.map(memberId));
    expect(invited("second")).toEqual(second.map(memberId));
    expect(invitesPerDay()).toEqual([6, 6, 6]);
  });

  test("people whose sender leaves the campaign go to one who can send, not to a signed-out one", async () => {
    workspace("w");
    for (const id of ["sender", "second"]) account(id, "w");
    account("out", "w", { status: "disconnected" });
    campaign("c", "w", { linkedInAccountId: "sender", senderAccountIds: ["sender"] });
    const people = queue("c", 6, { perDay: 2, row: { linkedInAccountId: "sender" } });
    await data.updateCampaign("w", "c", { linkedInAccountId: "second", senderAccountIds: ["second", "out"] });
    expect(people.map((id) => rowOf("c", id).linkedInAccountId)).toEqual(people.map(() => "second"));
  });

  test("a person stopped while the queue moves up stays stopped, and the others still move", async () => {
    workspace("w", { settings: { dailyInviteLimit: 5 } });
    account("sender", "w");
    campaign("c", "w");
    const people = queue("c", 10, { perDay: 5, from: 3 });
    const old = rowOf("c", people[4]).nextActionAt;
    hooks.beforeWrite = (path) => {
      if (path !== `campaignEnrollments/c-${people[0]}`) return;
      hooks.beforeWrite = undefined;
      change("campaignEnrollments", `c-${people[4]}`, { status: "stopped" });
    };

    expect(await data.bringQueuedInvitesForward("w")).toBe(9);

    expect(rowOf("c", people[4])).toMatchObject({ status: "stopped", nextActionAt: old });
    expect(waitingPerDay()).toEqual({ [today()]: 4, [today(1)]: 5 });
  });

  test("a Backfeed trade can still be undone after the queue has moved up", async () => {
    workspace("w", { settings: { dailyInviteLimit: 2, backfeedEnabled: true } });
    account("sender", "w");
    campaign("c", "w");
    const [first, , , , fifth] = queue("c", 6, { perDay: 2, from: 3 });
    const trade = [first, fifth].map((person) => ({ id: `c-${person}`, campaignId: "c", slot: rowOf("c", person).nextActionAt, stepIndex: 0 }));
    const { BACKFEED_STATE_COLLECTION } = await import("./backfeed");
    seed(BACKFEED_STATE_COLLECTION, "w", { workspaceId: "w", mode: "acting", runId: "run" });
    expect(await data.swapBackfeedSlots({ workspaceId: "w", runId: "run", sender: "sender", rows: trade })).toBe(true);
    const from = rowOf("c", fifth).backfeed!.from;

    expect(await data.bringQueuedInvitesForward("w")).toBe(6);

    // The two have changed places and moved up with everybody else.
    expect(daysOf("c", [fifth, first])).toEqual([today(), today(2)]);
    for (const person of [first, fifth]) expect(rowOf("c", person).backfeed!.to).toBe(rowOf("c", person).nextActionAt);
    expect(rowOf("c", fifth).backfeed!.from).toBe(from);

    expect(await data.restoreBackfeedSlots("w")).toEqual({ moved: 2, left: 0 });
    expect(daysOf("c", [first, fifth])).toEqual([today(), today(2)]);
    expectSpacedOut(waiting());
  });
});

describe("when the queue moves up", () => {
  function world() {
    workspace("w", { settings: { dailyInviteLimit: 2 } });
    account("sender", "w");
    campaign("c", "w");
    seed("usageDays", `sender-sender-${today()}`, { invites: 2 });
    return queue("c", 6, { perDay: 2 });
  }

  test("stopping a lead gives their place to the next one within one tick", async () => {
    const people = world();
    await tick();
    await data.stopLeadOutreach("w", people[0]);
    advance(2 * MINUTE);
    await tick();

    expect(waitingPerDay()).toEqual({ [today(1)]: 2, [today(2)]: 2, [today(3)]: 1 });
    expect(daysOf("c", [people[1], people[2]])).toEqual([today(1), today(1)]);
    const line = rows<{ message: string }>("automationRuns").map(({ message }) => message);
    expect(line).toContain("Moved 2 waiting invites to a new time.");
  });

  test("a raised daily limit moves people up within one tick", async () => {
    const people = world();
    await tick();
    await data.updateWorkspaceSettings("w", { dailyInviteLimit: 6 });
    advance(2 * MINUTE);
    await tick();
    expect(invited()).toEqual([memberId(people[0])]);
    expect(daysOf("c", people.slice(1))).toEqual([0, 0, 0, 1, 1].map((ahead) => today(ahead)));
  });

  test("a place the scheduler itself freed is given away within half an hour", async () => {
    const people = world();
    await tick();
    // The next one in line was found by an agent that is gone by then.
    change("leads", people[0], { sourceAgentId: "gone" });
    advance(DAY + MIDNIGHT + 5 * MINUTE);
    await tick();
    expect(rowOf("c", people[0]).status).toBe("stopped");

    await runFor(3 * HOUR);

    expect(invited()).toEqual([people[1], people[2]].map(memberId));
    expect(waitingPerDay()).toEqual({ [today(2)]: 2, [today(3)]: 1 });
  });

  test("the place of somebody LinkedIn takes no invite to is given away within half an hour", async () => {
    const people = world();
    linkedin.before = ({ operation, person }) => {
      if (operation === "invite" && person === memberId(people[0])) throw refused(422, "errors/cannot_resend_yet");
    };
    advance(DAY + MIDNIGHT + 5 * MINUTE);

    await runFor(3 * HOUR);

    expect(rowOf("c", people[0]).status).toBe("queued");
    expect(invited()).toEqual([people[1], people[2]].map(memberId));
  });

  test("the queue is read every six hours, not on every tick", async () => {
    const people = world();
    await tick();
    // A free place that nobody reported.
    change("campaignEnrollments", `c-${people[0]}`, { status: "stopped" });
    advance(5 * HOUR);
    await tick();
    expect(daysOf("c", [people[2]])).toEqual([today(2)]);
    advance(HOUR + 2 * MINUTE);
    await tick();
    expect(daysOf("c", [people[2]])).toEqual([today(1)]);
  });

  test("one workspace whose queue cannot be read does not hold up the others", async () => {
    for (const id of ["broken", "fine"]) {
      workspace(id, { settings: { dailyInviteLimit: 2 } });
      account(`${id}-sender`, id);
      campaign(id, id);
      queue(id, 2, { perDay: 2, name: id });
    }
    change("campaigns", "broken", { steps: null });
    await tick();

    expect(invited("fine-sender")).toEqual([memberId("fine0000x")]);
    expect(daysOf("fine", ["fine0001x"])).toEqual([today()]);
    expect(daysOf("broken", ["broken0000x"])).toEqual([today(1)]);
  });

  test("people move up as soon as outreach is switched on again", async () => {
    const people = world();
    await data.updateWorkspaceSettings("w", { outreachPaused: true });
    await tick();
    advance(DAY);
    // Tomorrow's two are due by now, and one of them has gone.
    change("campaignEnrollments", `c-${people[0]}`, { status: "stopped" });
    await data.updateWorkspaceSettings("w", { outreachPaused: false });
    await tick();

    expect(invited()).toEqual([memberId(people[1])]);
    expect(daysOf("c", people.slice(2))).toEqual([today(1), today(2), today(2), today(3)]);
  });
});

describe("after days in which nothing could go out", () => {
  // Sixty people wait, five a day, when everything stops for four days.
  async function world(stop: () => Promise<unknown> | void, back: () => Promise<unknown> | void) {
    workspace("w", { settings: { dailyInviteLimit: 5 } });
    account("sender", "w", { status: "connected" });
    campaign("c", "w", { linkedInAccountId: "sender" });
    const people = queue("c", 60, { perDay: 5, from: 0 });
    await stop();
    await runFor(4 * DAY);
    expect(invited()).toEqual([]);
    await back();
    await tick();
    advance(2 * MINUTE);
    await tick();
    return people;
  }

  const disconnected = [
    () => change("linkedinAccounts", "sender", { status: "disconnected" }),
    () => data.saveLinkedInAccount("w", { accountId: ownAccountId("sender"), displayName: "Sender", status: "connected" }),
  ] as const;
  const switchedOff = [
    () => data.updateWorkspaceSettings("w", { outreachPaused: true }),
    () => data.updateWorkspaceSettings("w", { outreachPaused: false }),
  ] as const;

  for (const [what, [stop, back]] of Object.entries({ disconnected, switchedOff })) {
    test(`no day is promised more invites than it can send, and those who were due go first (${what})`, async () => {
      const people = await world(stop, back);
      const planned = Object.entries(waitingPerDay()).filter(([date]) => date !== day(now()));
      expect(Math.max(...planned.map(([, count]) => count))).toBe(5);
      expect(planned).toHaveLength(11);

      await runFor(3 * DAY);
      const due = people.slice(0, 25).map(memberId);
      expect(invited().filter((person) => !due.includes(person))).toEqual([]);
      expect(Math.max(...invitesPerDay())).toBe(5);
      expect(invited().length).toBeGreaterThanOrEqual(15);
      if (what === "switchedOff") {
        expect(new Set(invited().slice(0, 15))).toEqual(new Set(people.slice(0, 15).map(memberId)));
      }
    });
  }

  test("a lower daily limit is shown at once, not day by day", async () => {
    workspace("w", { settings: { dailyInviteLimit: 6 } });
    account("sender", "w");
    campaign("c", "w");
    const people = queue("c", 24, { perDay: 6 });
    seed("usageDays", `sender-sender-${today()}`, { invites: 6 });
    await data.updateWorkspaceSettings("w", { dailyInviteLimit: 3 });
    await tick();
    expect(Math.max(...Object.values(waitingPerDay()))).toBe(3);
    expect(daysOf("c", people)).toEqual(people.map((_, index) => today(1 + Math.floor(index / 3))));
  });
});

test("a raised message limit reaches the people who already wait for their message", async () => {
  workspace("w", { settings: { dailyMessageLimit: 2 } });
  account("sender", "w");
  campaign("c", "w", { linkedInAccountId: "sender" });
  for (let index = 0; index < 12; index += 1) {
    const at = index < 2 ? index * 6 * MINUTE : MIDNIGHT + (Math.floor(index / 2) - 1) * DAY + index * 6 * MINUTE;
    lead(`m${index}x`, "c", {
      status: "connected", currentStepIndex: 2, connectionSentAt: iso(-3 * DAY), updatedAt: iso(-2 * DAY), nextActionAt: iso(at),
    }, { outreachStatus: "connected" });
  }
  // The one pass over messages from before this version is behind us.
  await tick();
  await data.updateWorkspaceSettings("w", { dailyMessageLimit: 20 });
  await runFor(3 * HOUR);
  expect(linkedin.messages).toHaveLength(12);
});

describe("a paused agent", () => {
  // Two agents share one LinkedIn account. The first one's leads stand in front.
  function world(limit = 2, size = 6) {
    workspace("w", { settings: { dailyInviteLimit: limit } });
    account("sender", "w");
    agent("a", "w");
    agent("b", "w");
    campaign("ca", "w", { groupId: "group-a" });
    campaign("cb", "w", { groupId: "group-b" });
    return {
      a: queue("ca", size, { perDay: limit, name: "a", extra: { sourceAgentId: "a" } }),
      b: queue("cb", size, { perDay: limit, from: 1 + size / limit, name: "b", extra: { sourceAgentId: "b" } }),
    };
  }

  test("gives its places to the other agent on the same account", async () => {
    const { b } = world();
    await data.pauseAgent("w", "a");
    await runFor(3 * DAY - 10 * HOUR);

    expect(invited()).toEqual(b.map(memberId));
    expect(invitesPerDay()).toEqual([2, 2, 2]);
  });

  test("does not hold back a lead that another agent finds now", async () => {
    world(2, 0);
    queue("ca", 40, { perDay: 2, name: "a", extra: { sourceAgentId: "a" } });
    seed("usageDays", `sender-sender-${today()}`, { invites: 2 });
    await data.pauseAgent("w", "a");

    expect(await find("ada", "cb", { sourceAgentId: "b" })).toBe(today(1));
  });

  test("parks only the invites that wait: nothing is sent or stopped, and a follow-up keeps its own time", async () => {
    const { a, b } = world();
    lead("connected", "ca", { status: "connected", currentStepIndex: 2, nextActionAt: iso(9 * HOUR) }, { sourceAgentId: "a", outreachStatus: "connected" });
    lead("pending", "ca", { status: "connection_sent", nextActionAt: iso(20 * DAY) }, { sourceAgentId: "a", outreachStatus: "invited" });
    lead("retry", "ca", { nextActionAt: iso(9 * HOUR), lastError: "LinkedIn request failed: 500" }, { sourceAgentId: "a" });
    lead("due", "ca", { nextActionAt: iso(-HOUR) }, { sourceAgentId: "a" });
    const before = new Map(rows<CampaignEnrollment>("campaignEnrollments").map((row) => [row.id, row]));

    await data.pauseAgent("w", "a");

    expect(marked().map((row) => row.id).sort()).toEqual([...a, "due"].map((person) => `ca-${person}`));
    for (const row of marked()) {
      expect({ ...row, pausedDeferredAt: undefined, updatedAt: "" }).toEqual({ ...before.get(row.id)!, pausedDeferredAt: undefined, updatedAt: "" });
    }
    for (const id of ["ca-connected", "ca-pending", "ca-retry", ...b.map((person) => `cb-${person}`)]) {
      expect(stored<CampaignEnrollment>("campaignEnrollments", id)).toEqual(before.get(id)!);
    }
    expect(linkedin.calls).toHaveLength(0);
  });

  test("gives its places away too when it was paused long ago", async () => {
    const { a, b } = world();
    change("agents", "a", { status: "paused" });
    await tick();

    expect(marked()).toHaveLength(a.length);
    expect(invited()).toEqual([memberId(b[0])]);
  });

  test("stays paused when its places cannot be freed", async () => {
    const { a } = world();
    const complaint = spyOn(console, "error").mockImplementation(() => {});
    hooks.beforeWrite = (path) => {
      if (path.startsWith("campaignEnrollments/")) throw new Error("14 UNAVAILABLE");
    };
    try {
      await data.pauseAgent("w", "a");
      expect(complaint).toHaveBeenCalledTimes(1);
    } finally {
      complaint.mockRestore();
      hooks.beforeWrite = undefined;
    }
    expect(stored("agents", "a")).toMatchObject({ status: "paused" });
    // The scheduler catches up.
    await tick();
    expect(marked()).toHaveLength(a.length);
  });
});

describe("a resumed agent", () => {
  function world(limit: number, a: number, b = 0) {
    workspace("w", { settings: { dailyInviteLimit: limit } });
    account("sender", "w");
    agent("a", "w");
    agent("b", "w");
    campaign("ca", "w", { groupId: "group-a" });
    campaign("cb", "w", { groupId: "group-b" });
    return {
      a: queue("ca", a, { perDay: limit, name: "a", extra: { sourceAgentId: "a" } }),
      b: queue("cb", b, { perDay: limit, name: "b", extra: { sourceAgentId: "b" } }),
    };
  }

  test("invites the people who came due during the pause before the others, a day's worth a day", async () => {
    const { a } = world(3, 18);
    await data.pauseAgent("w", "a");
    await runFor(3 * DAY);
    expect(linkedin.invites).toHaveLength(0);

    await data.resumeAgent("w", "a");

    expect(marked()).toHaveLength(0);
    expect(waiting()[0].nextActionAt).toBe(iso());
    expect(Object.values(waitingPerDay())).toEqual([3, 3, 3, 3, 3, 3]);
    expectSpacedOut(waiting());
    await runFor(6 * DAY);
    expect(invitesPerDay()).toEqual([3, 3, 3, 3, 3, 3]);
    // Nine came due meanwhile and three were up next.
    expect(invited().slice(0, 12).sort()).toEqual(a.slice(0, 12).map(memberId));
    expect(invited().slice(12)).toEqual(a.slice(12).map(memberId));
  });

  test("does not go to the back of the line after a short pause", async () => {
    // Two agents take turns on one account, one lead each a day.
    const { a, b } = world(1, 10, 10);
    a.forEach((person, index) => change("campaignEnrollments", `ca-${person}`, { nextActionAt: iso(MIDNIGHT + (2 * index + 1) * DAY) }));
    b.forEach((person, index) => change("campaignEnrollments", `cb-${person}`, { nextActionAt: iso(MIDNIGHT + (2 * index + 2) * DAY) }));
    seed("usageDays", `sender-sender-${today()}`, { invites: 1 });
    await tick();

    await data.pauseAgent("w", "a");
    advance(2 * MINUTE);
    await tick();
    expect(daysOf("cb", b.slice(0, 2))).toEqual([today(1), today(2)]);
    await data.resumeAgent("w", "a");

    expect(marked()).toHaveLength(0);
    expect(Object.values(waitingPerDay())).toEqual(Array(20).fill(1));
    expect(daysOf("ca", a.slice(0, 3))).toEqual([today(1), today(4), today(7)]);
    // Nobody waits longer than before the pause.
    b.forEach((person, index) => expect(day(rowOf("cb", person).nextActionAt) <= today(2 * index + 2)).toBe(true));
  });

  test("leaves nobody marked and everybody in order after two pauses in a row", async () => {
    const { a, b } = world(2, 8, 4);
    for (let round = 0; round < 2; round += 1) {
      await data.pauseAgent("w", "a");
      await data.resumeAgent("w", "a");
    }
    expect(marked()).toHaveLength(0);
    expect(Object.values(waitingPerDay())).toEqual([2, 2, 2, 2, 2, 2]);
    expect(times("ca", a)).toEqual([...times("ca", a)].sort());
    expect(times("cb", b)).toEqual([...times("cb", b)].sort());
  });

  test("leaves nobody marked when it is resumed while the pause is still being written", async () => {
    const { a } = world(300, 900);
    let resumed: Promise<void> | undefined;
    hooks.beforeWrite = (path) => {
      if (path === `campaignEnrollments/ca-${a[450]}`) resumed ??= data.resumeAgent("w", "a");
    };
    await data.pauseAgent("w", "a");
    await resumed;

    expect(resumed).toBeDefined();
    expect(stored("agents", "a")).toMatchObject({ status: "active" });
    expect(marked()).toHaveLength(0);
  });

  test("makes the parked people due at once when no plan can be made", async () => {
    world(2, 4);
    await data.pauseAgent("w", "a");
    const complaint = spyOn(console, "error").mockImplementation(() => {});
    hooks.afterQuery = (collection) => {
      if (collection === "linkedinAccounts") throw new Error("14 UNAVAILABLE");
    };
    try {
      await data.resumeAgent("w", "a");
    } finally {
      complaint.mockRestore();
    }
    expect(marked()).toHaveLength(0);
    expect(new Set(waiting().map((row) => row.nextActionAt))).toEqual(new Set([iso()]));
  });

  test("answers and follow-ups that waited for it are not put behind the invites", async () => {
    world(2, 40);
    lead("asks", "ca", { status: "reply_received", currentStepIndex: 3, nextActionAt: iso(-HOUR) }, { sourceAgentId: "a", outreachStatus: "replied" });
    lead("connected", "ca", { status: "connected", currentStepIndex: 2, nextActionAt: iso(-HOUR) }, { sourceAgentId: "a", outreachStatus: "connected" });
    await data.pauseAgent("w", "a");
    await tick();
    expect(marked()).toHaveLength(42);

    await data.resumeAgent("w", "a");

    expect(marked()).toHaveLength(0);
    for (const time of times("ca", ["asks", "connected"])) expect(time < iso(MINUTE)).toBe(true);
  });

  test("sends the messages that came due during the pause first, however many others are queued", async () => {
    workspace("w", { settings: { dailyMessageLimit: 20 } });
    account("sender", "w");
    for (const id of ["a", "b"]) {
      agent(id, "w");
      campaign(`c${id}`, "w", { groupId: `group-${id}` });
    }
    // Four days of follow-ups of the other agent, as many a day as the account may send.
    const others = Array.from({ length: 80 }, (_, index) => `b${String(index).padStart(2, "0")}x`);
    others.forEach((person, index) =>
      lead(person, "cb", {
        status: "message_sent", currentStepIndex: 4, updatedAt: iso(-DAY),
        nextActionAt: iso(MIDNIGHT + (1 + Math.floor(index / 20)) * DAY + (index % 20) * 6 * MINUTE),
      }, { sourceAgentId: "b", outreachStatus: "messaged" }));
    const accepted = ["a0x", "a1x", "a2x"];
    accepted.forEach((person, index) =>
      lead(person, "ca", { status: "connected", currentStepIndex: 2, nextActionAt: iso((10 + index * 6) * MINUTE) }, { sourceAgentId: "a", outreachStatus: "connected" }));
    seed("usageDays", `sender-sender-${today()}`, { messages: 18 });
    const before = new Map(others.map((person) => [person, rowOf("cb", person).nextActionAt]));

    await data.pauseAgent("w", "a");
    await runFor(HOUR);
    expect(marked()).toHaveLength(3);
    await data.resumeAgent("w", "a");

    // Two still fit today, the third is the first of tomorrow.
    expect(daysOf("ca", accepted)).toEqual([today(), today(), today(1)]);
    expect(Object.values(count([...times("ca", accepted), ...times("cb", others)].map(day)))).toEqual([2, 20, 20, 20, 20, 1]);
    // The others make room, and none of them goes ahead of its wait step.
    for (const person of others) expect(rowOf("cb", person).nextActionAt >= before.get(person)!).toBe(true);
  });

  test("does not wake the people of a campaign that is paused itself", async () => {
    const { a } = world(2, 4);
    await data.pauseAgent("w", "a");
    await data.pauseCampaign("w", "ca");
    const before = times("ca", a);
    await data.resumeAgent("w", "a");
    expect(marked()).toHaveLength(4);
    expect(times("ca", a)).toEqual(before);

    await data.resumeCampaign("w", "ca");
    expect(marked()).toHaveLength(0);
  });

  test("a person who is stopped while the agent is resumed stays as the stop left them", async () => {
    const { a } = world(2, 6);
    await data.pauseAgent("w", "a");
    hooks.beforeWrite = (path) => {
      if (path !== `campaignEnrollments/ca-${a[0]}`) return;
      hooks.beforeWrite = undefined;
      change("campaignEnrollments", `ca-${a[3]}`, { status: "stopped", nextActionAt: iso(-HOUR) });
    };
    await data.resumeAgent("w", "a");

    expect(rowOf("ca", a[3])).toMatchObject({ status: "stopped", nextActionAt: iso(-HOUR) });
    expect(marked().map((row) => row.id)).toEqual([`ca-${a[3]}`]);
    expect(waiting()).toHaveLength(5);
  });

  test("a campaign with more than 500 parked people can be resumed too", async () => {
    world(200, 0);
    queue("ca", 600, { perDay: 200, name: "a", row: { pausedDeferredAt: iso(-DAY) } });
    await data.pauseCampaign("w", "ca");
    await data.resumeCampaign("w", "ca");

    expect(marked()).toHaveLength(0);
    expect(Object.values(waitingPerDay()).reduce((sum, size) => sum + size, 0)).toBe(600);
    for (const size of Object.values(waitingPerDay())) expect(size).toBeLessThanOrEqual(200);
    expectSpacedOut(waiting());
  });
});

describe("the sends a new lead is planned around", () => {
  test("a campaign that still names the account row from before a reconnect keeps its places", async () => {
    workspace("w", { settings: { dailyInviteLimit: 2 } });
    account("old", "w", { accountId: ownAccountId("me"), status: "disconnected" });
    account("new", "w", { accountId: ownAccountId("me") });
    campaign("before", "w", { linkedInAccountId: "old" });
    campaign("after", "w", { linkedInAccountId: "new" });
    queue("before", 4, { perDay: 2, from: 1 });
    seed("usageDays", `sender-new-${today()}`, { invites: 2 });

    expect(await find("ada", "after")).toBe(today(3));
    // What the connected row sent today counts for the old campaign as well.
    expect(await find("grace", "before")).toBe(today(3));
  });

  test("people who are due but not invited yet keep today's places", async () => {
    workspace("w", { settings: { dailyInviteLimit: 2 } });
    account("sender", "w");
    campaign("c", "w");
    lead("first", "c", { nextActionAt: iso(-HOUR) });
    lead("second", "c", { nextActionAt: iso(-MINUTE) });

    expect(await find("ada", "c")).toBe(today(1));
  });

  test("waiting invites move up, however many people of the campaign are finished already", async () => {
    workspace("w", { settings: { dailyInviteLimit: 2 } });
    account("sender", "w");
    campaign("c", "w");
    for (let index = 0; index < 5000; index += 1) {
      seed("campaignEnrollments", `c-done${index}x`, {
        id: `c-done${index}x`, workspaceId: "w", campaignId: "c", leadId: `done${index}x`, status: "stopped",
        currentStepIndex: 5, nextActionAt: iso(-10 * DAY), createdAt: iso(-30 * DAY), updatedAt: iso(-10 * DAY),
      });
    }
    const people = queue("c", 3, { perDay: 1, from: 20 });
    lead("late", "c", { nextActionAt: iso(-3 * DAY) });
    await data.bringQueuedInvitesForward("w");
    expect(daysOf("c", ["late", ...people])).toEqual([day(iso(-3 * DAY)), today(), today(1), today(1)]);
  });

  test("a person nobody could invite for more than a day still holds no place", async () => {
    workspace("w", { settings: { dailyInviteLimit: 1 } });
    account("sender", "w");
    campaign("c", "w");
    lead("stuck", "c", { nextActionAt: iso(-25 * HOUR) });

    expect(await find("ada", "c")).toBe(today());
  });

  test("two workspaces of one owner that send from one LinkedIn account share its days", async () => {
    workspace("w", { settings: { dailyInviteLimit: 2 } });
    workspace("second", { ownerId: "w", settings: { dailyInviteLimit: 2 } });
    account("sender", "w");
    campaign("c", "w");
    campaign("d", "second");
    queue("c", 4, { perDay: 2, from: 0, name: "c" });
    for (const row of waiting()) change("campaignEnrollments", row.id, { nextActionAt: new Date(Date.parse(row.nextActionAt) + 11 * HOUR).toISOString() });

    expect(await find("ada", "d")).toBe(today(2));

    // Moving up looks at both queues as well, and only at its own people.
    queue("d", 2, { perDay: 2, from: 6, name: "d" });
    expect(await data.bringQueuedInvitesForward("second")).toBe(2);
    expect(daysOf("d", ["d0000x", "d0001x"])).toEqual([today(2), today(3)]);
    expect(waitingPerDay()).toEqual({ [today()]: 2, [today(1)]: 2, [today(2)]: 2, [today(3)]: 1 });

    // With its outreach switched off, the other queue holds nothing.
    change("workspaces", "w", { settings: { ...stored<{ settings: object }>("workspaces", "w")!.settings, outreachPaused: true } });
    expect(await find("grace", "d")).toBe(today());
  });

  test("two workspaces on one LinkedIn account do not push each other's invites off their days", async () => {
    for (const timezone of ["UTC", "Asia/Kolkata"]) {
      startWorld();
      workspace("w", { settings: { dailyInviteLimit: 1 } });
      workspace("second", { ownerId: "w", timezone, settings: { dailyInviteLimit: 2 } });
      account("sender", "w");
      campaign("c", "w");
      campaign("d", "second");
      // One of each a day, booked before "w" lowered its limit from two.
      const ours = queue("c", 5, { perDay: 1, name: "c" });
      const theirs = queue("d", 5, { perDay: 1, name: "d" });
      for (const person of theirs) change("campaignEnrollments", `d-${person}`, { nextActionAt: new Date(Date.parse(rowOf("d", person).nextActionAt) + HOUR).toISOString() });
      const booked = [...times("c", ours), ...times("d", theirs)];

      for (const id of ["w", "second", "w", "second"]) await data.bringQueuedInvitesForward(id);
      // Today has room for the first of them; what follows moves up, nothing back.
      const after = [...times("c", ours), ...times("d", theirs)];
      expect(after.filter((time, index) => time > booked[index])).toEqual([]);
      // And the plan has settled.
      expect(await data.bringQueuedInvitesForward("w") + await data.bringQueuedInvitesForward("second")).toBe(0);
    }
  });
});

describe("people whose turn comes on a full day", () => {
  test("the one who has waited longest goes first the next day, not the one whose name does", async () => {
    workspace("w", { settings: { dailyMessageLimit: 2 } });
    account("sender", "w");
    campaign("c", "w");
    const accepted = (id: string, at: number, joined = -DAY) => {
      lead(id, "c", {
        status: "connected", currentStepIndex: 2, connectionSentAt: iso(joined), nextActionAt: iso(at), createdAt: iso(joined),
      }, { outreachStatus: "connected" });
      acceptsInvite(id);
    };
    // Today's two messages, and three people it has no place for.
    for (const id of ["abe", "bob"]) accepted(id, -MINUTE);
    for (const id of ["cy", "dee"]) accepted(id, 0);
    accepted("zoe", 0, -9 * DAY);
    // The days after it are booked up too.
    for (const ahead of [1, 2, 3]) {
      accepted(`ada${ahead}x`, MIDNIGHT + ahead * DAY);
      accepted(`ben${ahead}x`, MIDNIGHT + ahead * DAY + 6 * MINUTE);
    }

    await runFor(4 * DAY);
    const toZoe = linkedin.messages.filter(({ to }) => to === memberId("zoe"));
    expect(toZoe.map(({ at }) => day(at))).toEqual([today(1)]);
  });
});

describe("planSendSchedule with people who already have a place", () => {
  const plan = (input: Partial<Parameters<typeof planSendSchedule>[0]>) =>
    planSendSchedule({ nowMs: MONDAY, timezone: "UTC", window: "always", dailyInviteLimit: 2, dailyMessageLimit: 10, actions: [], ...input });
  const held = (id: string, heldAt: number, extra = {}) => ({ id, kind: "invite" as const, earliestAt: MONDAY, heldAt, ...extra });

  test("they move only to an earlier day, and what they leave is free for the next one", () => {
    // Ids in reverse, so that only the time they hold can give the order.
    const actions = ["d", "c", "b", "a"].map((id, index) => held(id, MONDAY + (index + 1) * DAY));
    expect([...plan({ dailyInviteLimit: 1, actions })]).toEqual([
      ["d", MONDAY],
      ["c", MONDAY + MIDNIGHT + DAY],
      ["b", MONDAY + MIDNIGHT + 2 * DAY],
      ["a", MONDAY + MIDNIGHT + 3 * DAY],
    ]);
  });

  test("a free place later on the same day moves nobody", () => {
    const at = MONDAY + 5 * HOUR;
    expect(plan({ actions: [held("a", at)] }).get("a")).toBe(at);
  });

  test("a day with too many keeps the first ones, and the others go to the next day in their order", () => {
    const at = MONDAY + DAY;
    const reservedSends = [0, 1].map((index) => ({ id: `today-${index}`, at: MONDAY + index * HOUR, kind: "invite" as const }));
    const actions = [held("a", at), held("b", at + 6 * MINUTE), held("c", at + 12 * MINUTE), held("d", at + DAY), held("e", at + DAY + 6 * MINUTE)];
    const slots = plan({ reservedSends, actions });
    expect([...slots].map(([id, slot]) => [id, day(slot)])).toEqual([
      ["a", today(1)], ["b", today(1)], ["c", today(2)], ["d", today(2)], ["e", today(3)],
    ]);
    // Only the ones that had to move did.
    expect([slots.get("a"), slots.get("b"), slots.get("d")]).toEqual([at, at + 6 * MINUTE, at + DAY]);
  });

  test("a lower limit on a queue of months is planned in a moment, because the website waits for it", () => {
    const zones = ["Europe/London", "America/Los_Angeles", "America/New_York", "Asia/Tokyo"];
    const people = Array.from({ length: 2400 }, (_, index) => ({
      id: `p${String(index).padStart(4, "0")}`, kind: "invite" as const, earliestAt: MONDAY,
      window: "business" as const, timezone: zones[index % 4],
    }));
    const booked = plan({ dailyInviteLimit: 15, actions: people });
    const started = process.cpuUsage().user;
    const moved = plan({ dailyInviteLimit: 10, actions: people.map((person) => ({ ...person, heldAt: booked.get(person.id)! })) });
    const seconds = (process.cpuUsage().user - started) / 1e6;
    expect(Math.max(...Object.values(count([...moved.values()].map((slot) => day(slot)))))).toBe(10);
    expect(seconds).toBeLessThan(1.5);
  });

  test("a time outside the send window is no place to stay at", () => {
    const night = MONDAY + 2 * DAY + 13 * HOUR;
    const slot = plan({ window: "business", dailyInviteLimit: 1, reservedSends: [0, 1].map((index) => ({ id: `${index}`, at: MONDAY + index * DAY, kind: "invite" as const })), actions: [held("a", night)] }).get("a")!;
    expect(day(slot)).toBe(today(2));
    expect(new Date(slot).getUTCHours()).toBe(9);
  });
});
