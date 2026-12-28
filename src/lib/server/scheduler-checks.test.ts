// What Omentir notices on LinkedIn by itself: replies, accepted invites, and the
// old invites it takes back. Every test runs the real tick.
import { beforeEach, expect, test } from "bun:test";
import {
  account, acceptsInvite, advance, agent, campaign, change, classified, DAY, emails, hooks, HOUR, invitePending,
  isPending, iso, lead, leadFinding, leadOf, leadWrites, linkedin, loadScheduler, memberId, MINUTE, model, now,
  ownAccountId, ownerWrites, refused, remove, rowOf, rows, run, seed, settle, startWorld, stored, tick, workspace,
} from "./test-scheduler";
import type { LinkedInCall } from "./test-scheduler";
import type { AutomationRun, CampaignEnrollment, Conversation, Lead } from "./types";

await loadScheduler();

beforeEach(() => startWorld());

// One owner, one LinkedIn account, one running campaign.
function office() {
  workspace("w");
  account("sender", "w");
  campaign("c", "w");
}

// An account that sent something lately is checked every few minutes, any other
// one every hour.
const inUse = (id = "sender") => seed("actionSpacing", id, { lastSentAt: now() - HOUR });

// Without a campaign on it, an account is only checked while its login works.
const signedIn = (id: string) => seed("linkedinSessions", ownAccountId(id), { status: "active" });

// An invite that went out `days` ago. It is in LinkedIn's list of open invites
// only when a test puts it there with invitePending().
function invited(id: string, campaignId = "c", days = 2, row: Partial<CampaignEnrollment> = {}, extra: Partial<Lead> = {}) {
  lead(id, campaignId, {
    status: "connection_sent",
    currentStepIndex: 1,
    connectionSentAt: iso(-days * DAY),
    nextActionAt: iso((21 - days) * DAY),
    ...row,
  }, { outreachStatus: "invited", ...extra });
}

// A lead who has the first message and may answer it.
function messaged(id: string, campaignId = "c") {
  lead(id, campaignId, {
    status: "message_sent",
    currentStepIndex: 3,
    connectionSentAt: iso(-5 * DAY),
    nextActionAt: iso(20 * DAY),
  }, { outreachStatus: "messaged" });
}

const people = (count: number, from = 0) =>
  Array.from({ length: count }, (_, index) => `person${String(from + index).padStart(3, "0")}`);
const calls = (operation: LinkedInCall["operation"]) =>
  linkedin.calls.filter((call) => call.operation === operation);
const views = () => calls("profile").map((call) => call.person);
const members = (names: string[]) => names.map(memberId);
const repliesOf = (id: string, workspaceId = "w") =>
  (stored<Conversation>("conversations", `${workspaceId}-${id}`)?.messages ?? [])
    .filter((message) => message.direction === "inbound")
    .map((message) => message.body);
const answersTo = (id: string) => linkedin.messages.filter((message) => message.to === memberId(id));
const logged = (kind: AutomationRun["kind"]) =>
  rows<AutomationRun>("automationRuns").filter((entry) => entry.kind === kind);

// A connection too old to be among the newest ones LinkedIn lists. Only the
// person's own profile still tells.
function connectedLongAgo(id: string) {
  acceptsInvite(id);
  for (const other of people(500, 400)) acceptsInvite(other);
}

// ---- Beside a lead search ----

test("a reply is noticed while a lead search is still running, and the search still counts in the summary", async () => {
  office();
  agent("a", "w", { nextRunAt: iso(-MINUTE) });
  messaged("ada");
  leadWrites("ada", "Tell me more.");
  const search = Promise.withResolvers<{ leadsAdded: number }>();
  leadFinding.run = () => search.promise;

  const running = tick();
  await settle();
  expect(leadFinding.runs).toHaveLength(1);
  expect(repliesOf("ada")).toEqual(["Tell me more."]);
  expect(logged("cron")).toHaveLength(0);

  search.resolve({ leadsAdded: 3 });
  await running;
  expect(logged("cron")).toHaveLength(1);
  expect(logged("cron")[0]).toMatchObject({ status: "completed" });
  expect(logged("cron")[0].message).toContain("Agents: 1");
  expect(logged("cron")[0].message).toContain("leads: 3");
});

test("still true: a lead search that breaks down costs nobody their reply, and the summary says so", async () => {
  office();
  messaged("ada");
  leadWrites("ada", "Tell me more.");
  let broken = false;
  hooks.afterQuery = (collection) => {
    if (collection !== "agents" || broken) return;
    broken = true;
    throw new Error("The database is away.");
  };
  await tick();
  expect(repliesOf("ada")).toEqual(["Tell me more."]);
  expect(logged("cron")[0]).toMatchObject({ status: "error" });
  expect(logged("cron")[0].message).toContain("agents: The database is away.");
});

test("still true: invites go out while a lead search is running", async () => {
  office();
  agent("a", "w", { nextRunAt: iso(-MINUTE) });
  const search = Promise.withResolvers<{ leadsAdded: number }>();
  leadFinding.run = () => search.promise;
  const running = tick();
  await settle();
  advance(2 * MINUTE);
  lead("ada", "c");
  await tick();
  expect(linkedin.invites.map((invite) => invite.to)).toEqual([memberId("ada")]);
  search.resolve({ leadsAdded: 0 });
  await running;
});

// ---- One LinkedIn account in several workspaces ----

function twoWorkspaces() {
  office();
  workspace("second", { ownerId: "w" });
  campaign("d", "second", { linkedInAccountId: "sender" });
}

test("someone who accepts is noticed in every workspace that uses the LinkedIn account, with one look at its lists", async () => {
  twoWorkspaces();
  invited("ada", "c");
  invited("grace", "d");
  acceptsInvite("ada");
  acceptsInvite("grace");
  await tick();
  expect(rowOf("c", "ada").status).toBe("connected");
  expect(rowOf("d", "grace").status).toBe("connected");
  expect(leadOf("grace").outreachStatus).toBe("connected");
  expect(calls("connections")).toHaveLength(1);
  // The second one is for taking old invites back.
  expect(calls("sent invites")).toHaveLength(2);
  expect(calls("profile")).toHaveLength(0);
});

test("a person saved in two workspaces is recognised in both", async () => {
  twoWorkspaces();
  invited("ada", "c");
  invited("ada-again", "d", 2, {}, { name: "ada Lead", providerProfileId: memberId("ada") });
  acceptsInvite("ada");
  await tick();
  expect(rowOf("c", "ada").status).toBe("connected");
  expect(rowOf("d", "ada-again").status).toBe("connected");
  expect(calls("profile")).toHaveLength(0);
});

test("the invite note of the second workspace is not taken for a message the owner typed", async () => {
  twoWorkspaces();
  const note = "Your work on pricing caught my eye.";
  const [connect, ...rest] = stored<{ steps: object[] }>("campaigns", "d")!.steps;
  change("campaigns", "d", { steps: [{ ...connect, includeNote: true, noteTemplate: note }, ...rest] });
  // An invite from before Omentir kept the note's text on the row.
  invited("grace", "d");
  acceptsInvite("grace");
  ownerWrites("grace", note);
  await tick();
  expect(rowOf("d", "grace")).toMatchObject({ status: "connected" });
  expect(rowOf("d", "grace").lastError).toBeUndefined();
});

test("still true: a workspace that switched its automation off by command is left out of the checks", async () => {
  twoWorkspaces();
  invited("grace", "d");
  acceptsInvite("grace");
  process.env.AUTOMATION_PAUSED_WORKSPACE_IDS = "second";
  try {
    await tick();
  } finally {
    delete process.env.AUTOMATION_PAUSED_WORKSPACE_IDS;
  }
  expect(rowOf("d", "grace").status).toBe("connection_sent");
});

// ---- A sender who was taken out of the campaign ----

test("someone invited by a sender who has left the campaign still gets their message after accepting", async () => {
  workspace("w");
  account("sender", "w");
  account("former", "w");
  signedIn("former");
  campaign("c", "w", { linkedInAccountId: "sender", senderAccountIds: ["sender"] });
  invited("ada", "c", 2, { linkedInAccountId: "former" });
  acceptsInvite("ada", "former");
  await tick();
  expect(rowOf("c", "ada").status).toBe("connected");
  await run(3 * HOUR);
  expect(linkedin.messages).toMatchObject([{ account: ownAccountId("former"), to: memberId("ada") }]);
});

test("the same goes for a sender who still works in another campaign, and for one of another workspace", async () => {
  twoWorkspaces();
  account("former", "w");
  signedIn("former");
  change("campaigns", "c", { linkedInAccountId: "sender" });
  campaign("e", "w", { linkedInAccountId: "former" });
  invited("ada", "c", 2, { linkedInAccountId: "former" });
  invited("grace", "d", 2, { linkedInAccountId: "former" });
  acceptsInvite("ada", "former");
  acceptsInvite("grace", "former");
  await tick();
  expect(rowOf("c", "ada").status).toBe("connected");
  expect(rowOf("d", "grace").status).toBe("connected");
});

test("a sender who has left is also asked about invites the campaign had given up on", async () => {
  workspace("w");
  account("sender", "w");
  account("former", "w");
  signedIn("former");
  campaign("c", "w", { linkedInAccountId: "sender" });
  invited("ada", "c", 25, { linkedInAccountId: "former", status: "stopped", inviteExpired: true });
  acceptsInvite("ada", "former");
  await tick();
  expect(rowOf("c", "ada").status).toBe("connected");
});

test("still true: a sender whose LinkedIn is disconnected is not asked", async () => {
  workspace("w");
  account("sender", "w");
  account("former", "w", { status: "disconnected" });
  signedIn("former");
  campaign("c", "w", { linkedInAccountId: "sender" });
  invited("ada", "c", 2, { linkedInAccountId: "former" });
  acceptsInvite("ada", "former");
  await tick();
  expect(calls("connections").filter((call) => call.account === ownAccountId("former"))).toHaveLength(0);
  expect(rowOf("c", "ada").status).toBe("connection_sent");
});

// ---- One failure ----

test("a lead deleted while the check runs does not cost the others their acceptance", async () => {
  office();
  for (const id of ["ada", "grace", "linus"]) {
    invited(id);
    acceptsInvite(id);
  }
  linkedin.after = (call) => {
    if (call.operation === "connections") remove("campaignEnrollments", "c-ada");
  };
  await tick();
  expect(rowOf("c", "grace").status).toBe("connected");
  expect(rowOf("c", "linus").status).toBe("connected");
});

for (const [why, breakIt] of [
  ["LinkedIn does not show its lists", () => {
    linkedin.before = (call) => {
      if (call.operation === "connections" || call.operation === "sent invites") throw refused(500);
    };
  }],
  ["the database is away for a moment", () => {
    let claimed = false;
    hooks.beforeWrite = (path) => {
      if (path === "automationLocks/task-connection-sweep-sender") claimed = true;
    };
    hooks.afterQuery = (collection) => {
      if (claimed && collection === "campaignEnrollments") throw new Error("The database is away.");
    };
  }],
] as const) {
  test(`when ${why}, accepted invites are looked for again after a quarter of an hour, not at once and not hours later`, async () => {
    office();
    inUse();
    invited("ada");
    acceptsInvite("ada");
    breakIt();
    await tick();
    linkedin.before = undefined;
    hooks.beforeWrite = undefined;
    hooks.afterQuery = undefined;
    const tried = calls("connections").length;

    await run(14 * MINUTE);
    expect(calls("connections")).toHaveLength(tried);
    expect(rowOf("c", "ada").status).toBe("connection_sent");
    await run(6 * MINUTE);
    expect(rowOf("c", "ada").status).toBe("connected");
  });
}

// ---- Invites that vanished without an answer ----

test("twenty people who never answered do not hide the one who accepted", async () => {
  office();
  for (const id of people(25)) invited(id);
  invited("zoe");
  acceptsInvite("zoe");
  await tick();
  expect(rowOf("c", "zoe").status).toBe("connected");
  // Each look opens a profile, and LinkedIn watches how many an account opens.
  expect(calls("profile")).toHaveLength(20);
});

test("a person who did not accept is looked at again after three days, not at every check", async () => {
  office();
  inUse();
  invited("ada");
  for (let checks = 0; checks < 36; checks += 1) {
    await tick();
    advance(2 * HOUR);
  }
  expect(views()).toEqual(members(["ada"]));
  acceptsInvite("ada");
  await tick();
  expect(rowOf("c", "ada").status).toBe("connected");
});

test("people nobody looked at yet come first, then those looked at longest ago", async () => {
  office();
  inUse();
  for (const id of people(45)) invited(id);
  const check = async () => {
    linkedin.calls = [];
    await tick();
    advance(2 * HOUR);
    return views();
  };
  expect(await check()).toEqual(members(people(20)));
  expect(await check()).toEqual(members(people(20, 20)));
  expect(await check()).toEqual(members(people(5, 40)));
  expect(await check()).toEqual([]);
  advance(3 * DAY);
  expect(await check()).toEqual(members(people(20)));
  expect(await check()).toEqual(members(people(20, 20)));
});

test("a profile nobody can open does not take another person's place at the next check", async () => {
  office();
  inUse();
  const gone = people(20);
  for (const id of gone) invited(id);
  invited("zoe");
  connectedLongAgo("zoe");
  linkedin.before = (call) => {
    if (call.operation === "profile" && members(gone).includes(call.person!)) throw refused(404);
  };
  await tick();
  expect(rowOf("c", "zoe").status).toBe("connection_sent");
  advance(2 * HOUR);
  await tick();
  expect(rowOf("c", "zoe").status).toBe("connected");
});

test("a look that failed says nothing: the person is looked at again after hours, not after three days", async () => {
  office();
  inUse();
  invited("ada", "c", 4);
  connectedLongAgo("ada");
  linkedin.before = (call) => {
    if (call.operation === "profile") throw refused(500);
  };
  await tick();
  expect(rowOf("c", "ada").status).toBe("connection_sent");
  linkedin.before = undefined;
  await run(14 * HOUR);
  expect(leadOf("ada").outreachStatus).not.toBe("invited");
});

test("hundreds of invites that ran out during weeks off do not open hundreds of profiles at once", async () => {
  office();
  inUse();
  for (const id of people(120)) {
    invited(id, "c", 25, { nextActionAt: iso(-4 * DAY) });
    invitePending(id, now() - 25 * DAY);
  }
  await run(HOUR);
  expect(calls("profile")).toHaveLength(75);
  // Whoever had no turn today gets it on the next day.
  await run(DAY);
  expect(rows<CampaignEnrollment>("campaignEnrollments").every((row) => row.status === "stopped")).toBe(true);
});

test("an invited person whose profile is gone is given up on after a week, not looked up for ever", async () => {
  office();
  inUse();
  invited("ada", "c", 21);
  invitePending("ada", now() - 21 * DAY);
  linkedin.before = (call) => {
    if (call.operation === "profile") throw refused(404);
  };
  await run(6 * DAY);
  expect(rowOf("c", "ada").status).toBe("connection_sent");
  await run(2 * DAY);
  expect(rowOf("c", "ada")).toMatchObject({ status: "stopped", inviteExpired: true });
  expect(calls("profile")).toHaveLength(15);
});

test("the twenty looks of one check are shared by all workspaces on the account", async () => {
  twoWorkspaces();
  for (const id of people(15)) invited(id, "c");
  for (const id of people(15, 15)) invited(id, "d");
  await tick();
  expect(calls("profile")).toHaveLength(20);
});

test("a person invited again is looked at again, whatever the last look said", async () => {
  office();
  invited("ada", "c", 1, { acceptanceCheckedAt: iso(-2 * DAY) });
  connectedLongAgo("ada");
  await tick();
  expect(rowOf("c", "ada").status).toBe("connected");
});

test("a look that finds nothing changes nothing for a lead who was stopped meanwhile", async () => {
  office();
  invited("ada");
  linkedin.after = (call) => {
    if (call.operation === "profile") change("campaignEnrollments", "c-ada", { status: "stopped", lastError: "Stopped." });
  };
  await tick();
  const before = rowOf("c", "ada");
  expect(before).toMatchObject({ status: "stopped", lastError: "Stopped." });
  expect(before.acceptanceCheckedAt).toBeUndefined();
});

test("the unanswered invites of a paused campaign are not looked up for ever", async () => {
  office();
  inUse();
  change("campaigns", "c", { status: "paused" });
  // Four weeks old: Omentir itself has taken them back.
  for (const id of people(3)) invited(id, "c", 28);
  for (let checks = 0; checks < 50; checks += 1) {
    await tick();
    advance(2 * HOUR);
  }
  expect(views()).toEqual(members(people(3)));
});

for (const paused of ["agent", "campaign"] as const) {
  test(`still true: someone who accepts while the ${paused} is paused is kept, and hears nothing until it is resumed`, async () => {
    office();
    agent("a", "w", { status: paused === "agent" ? "paused" : "active" });
    if (paused === "campaign") change("campaigns", "c", { status: "paused" });
    invited("ada", "c", 2, {}, { sourceAgentId: "a" });
    acceptsInvite("ada");
    await tick();
    expect(rowOf("c", "ada").status).toBe("connected");
    await run(DAY);
    expect(linkedin.messages).toHaveLength(0);

    const data = await import("./data");
    if (paused === "agent") await data.resumeAgent("w", "a");
    else await data.resumeCampaign("w", "c");
    await run(3 * HOUR);
    expect(answersTo("ada")).toHaveLength(1);
  });
}

test("a lead with an older invite that was given up on is recognised from the list, without opening their profile", async () => {
  office();
  campaign("d", "w");
  invited("ada", "c", 40, { status: "stopped", inviteExpired: true });
  invited("ada", "d");
  acceptsInvite("ada");
  await tick();
  expect(rowOf("d", "ada").status).toBe("connected");
  expect(rowOf("c", "ada").status).toBe("stopped");
  expect(calls("profile")).toHaveLength(0);
});

test("two invites that were given up on start one sequence when the lead accepts, not two", async () => {
  office();
  campaign("d", "w");
  invited("ada", "c", 60, { status: "stopped", inviteExpired: true });
  invited("ada", "d", 30, { status: "stopped", inviteExpired: true });
  acceptsInvite("ada");
  await tick();
  expect(rowOf("d", "ada").status).toBe("connected");
  expect(rowOf("c", "ada").status).toBe("stopped");
});

// ---- A reply check that did not finish ----

const REPLY_CHECK = "automationLocks/task-reply-sync-sender";

// What a deploy in the middle of a check leaves behind: the check was claimed,
// nothing was read, and nothing after that was written.
function killedWhileReading() {
  let claimed = false;
  hooks.beforeWrite = (path) => {
    if (path !== REPLY_CHECK) return;
    if (claimed) throw new Error("The process is gone.");
    claimed = true;
  };
  linkedin.before = (call) => {
    if (call.operation === "inbox") throw refused(500);
  };
}
function backAgain() {
  hooks.beforeWrite = undefined;
  linkedin.before = undefined;
}

test("a reply that was waiting when a deploy killed the check is still noticed", async () => {
  office();
  messaged("ada");
  await tick();
  advance(20 * MINUTE);
  leadWrites("ada", "Tell me more.");
  advance(40 * MINUTE);
  killedWhileReading();
  await tick();
  backAgain();
  expect(repliesOf("ada")).toEqual([]);
  advance(HOUR);
  await tick();
  expect(repliesOf("ada")).toEqual(["Tell me more."]);
});

for (const [how, breakIt] of [
  ["failed", () => { linkedin.before = (call) => { if (call.operation === "inbox") throw refused(500); }; }],
  ["was killed by a deploy", killedWhileReading],
] as const) {
  test(`when the first check of a new account ${how}, the replies of its last day are still read`, async () => {
    office();
    messaged("ada");
    leadWrites("ada", "Tell me more.", "sender", now() - 5 * HOUR);
    breakIt();
    await tick();
    backAgain();
    expect(repliesOf("ada")).toEqual([]);
    advance(HOUR);
    await tick();
    expect(repliesOf("ada")).toEqual(["Tell me more."]);
  });
}

test("still true: an account last checked by the previous release goes on from there", async () => {
  office();
  messaged("ada");
  messaged("grace");
  seed("automationLocks", "task-reply-sync-sender", { taskId: "reply-sync-sender", lastRunAt: now() - 2 * HOUR });
  leadWrites("ada", "Tell me more.", "sender", now() - 2 * HOUR - 5 * MINUTE);
  leadWrites("grace", "From last week.", "sender", now() - 7 * DAY);
  await tick();
  expect(repliesOf("ada")).toEqual(["Tell me more."]);
  expect(repliesOf("grace")).toEqual([]);
});

test("a long check that breaks off is made up for, although a shorter one ran meanwhile", async () => {
  office();
  inUse();
  messaged("ada");
  leadWrites("ada", "Tell me more.", "sender", now() - 5 * HOUR);
  const inbox = Promise.withResolvers<void>();
  linkedin.before = (call) => (call.operation === "inbox" ? inbox.promise : undefined);
  const long = tick();
  await settle();
  linkedin.before = undefined;
  advance(6 * MINUTE);
  await tick();
  inbox.reject(refused(500));
  await long;
  expect(repliesOf("ada")).toEqual([]);
  await run(8 * MINUTE);
  expect(repliesOf("ada")).toEqual(["Tell me more."]);
});

test("still true: while a long check runs, the next one reads only what is new", async () => {
  office();
  inUse();
  messaged("ada");
  for (let index = 0; index < 250; index += 1) leadWrites("stranger", "Hi", "sender", now() - 5 * HOUR);
  const inbox = Promise.withResolvers<void>();
  linkedin.before = (call) => (call.operation === "inbox" ? inbox.promise : undefined);
  const long = tick();
  await settle();
  linkedin.before = undefined;
  advance(6 * MINUTE);
  leadWrites("ada", "Tell me more.");
  linkedin.calls = [];
  await tick();
  expect(repliesOf("ada")).toEqual(["Tell me more."]);
  expect(calls("inbox")).toHaveLength(1);
  inbox.resolve();
  await long;
});

test("replies that are read a second time are answered once, mailed once and labelled once", async () => {
  workspace("w", { notificationEmail: "owner@example.com" });
  account("sender", "w");
  campaign("c", "w", { replyHandling: "ai_until_booked" });
  campaign("d", "w", { replyHandling: "handoff" });
  inUse();
  messaged("ada", "c");
  messaged("grace", "d");
  leadWrites("ada", "Sounds interesting, how does it work?");
  leadWrites("grace", "Sounds interesting, how does it work?");
  // Everything was read and stored, then the process was gone.
  let writes = 0;
  hooks.beforeWrite = (path) => {
    if (path === REPLY_CHECK && (writes += 1) > 1) throw new Error("The process is gone.");
  };
  await tick();
  hooks.beforeWrite = undefined;
  expect(repliesOf("ada")).toHaveLength(1);
  // Every message of the last day is read again.
  change("automationLocks", "task-reply-sync-sender", { lastRunAt: 0, readUpTo: 0 });
  await run(HOUR);
  expect(repliesOf("ada")).toHaveLength(1);
  expect(repliesOf("grace")).toHaveLength(1);
  expect(answersTo("ada")).toHaveLength(1);
  expect(answersTo("grace")).toHaveLength(0);
  expect(model.calls.filter((call) => call.kind === "classify")).toHaveLength(2);
  expect(new Set(emails.map((email) => email.input.idempotencyKey)).size).toBe(1);
});

test("still true: two checks at the same moment store a reply once and answer it once", async () => {
  office();
  inUse();
  messaged("ada");
  leadWrites("ada", "Sounds interesting, how does it work?");
  const inbox = Promise.withResolvers<void>();
  linkedin.after = (call) => (call.operation === "inbox" ? inbox.promise : undefined);
  const first = tick();
  await settle();
  linkedin.after = undefined;
  advance(6 * MINUTE);
  const second = tick();
  inbox.resolve();
  await Promise.all([first, second]);
  await run(HOUR);
  expect(repliesOf("ada")).toHaveLength(1);
  expect(answersTo("ada")).toHaveLength(1);
});

// ---- More messages than one read covers ----

// Two thousand newer messages: one read ends before it gets to what is older.
function busyInbox() {
  for (let index = 0; index < 2000; index += 1) leadWrites("stranger", "Hi", "sender", now() - HOUR);
}
const lastChecked = (ago: number) =>
  seed("automationLocks", "task-reply-sync-sender", { taskId: "reply-sync-sender", lastRunAt: now() - ago });

test("a partial chat preserves the read position without holding back other people's replies", async () => {
  office();
  inUse();
  messaged("ada");
  messaged("grace");
  lastChecked(HOUR);
  linkedin.incompleteInbox = true;
  leadWrites("grace", "Me too.");
  await tick();
  expect(repliesOf("grace")).toEqual(["Me too."]);

  linkedin.incompleteInbox = false;
  leadWrites("ada", "Tell me more.", "sender", now() - 15 * MINUTE);
  advance(10 * MINUTE);
  await tick();
  expect(repliesOf("ada")).toEqual(["Tell me more."]);
  expect(repliesOf("grace")).toEqual(["Me too."]);
  expect(stored<{ readUpTo: number }>("automationLocks", "task-reply-sync-sender")?.readUpTo).toBe(now());
});

test("a reply behind thousands of newer messages is still noticed", async () => {
  office();
  messaged("ada");
  messaged("grace");
  lastChecked(5 * HOUR);
  leadWrites("ada", "Tell me more.", "sender", now() - 3 * HOUR);
  busyInbox();
  leadWrites("grace", "Me too.");
  await tick();
  expect(repliesOf("grace")).toEqual(["Me too."]);
  expect(repliesOf("ada")).toEqual(["Tell me more."]);
  // The next check reads from here, not the whole stretch again.
  linkedin.calls = [];
  advance(HOUR);
  await tick();
  expect(calls("inbox")).toHaveLength(1);
});

test("a read that broke off goes on where it stopped, also after a deploy", async () => {
  office();
  inUse();
  messaged("ada");
  messaged("grace");
  lastChecked(5 * HOUR);
  leadWrites("ada", "Tell me more.", "sender", now() - 4 * HOUR);
  for (let index = 0; index < 100; index += 1) leadWrites("stranger", "Hello", "sender", now() - 3 * HOUR);
  leadWrites("grace", "Me too.", "sender", now() - 2 * HOUR);
  busyInbox();
  // The older messages take two reads. The second one fails.
  linkedin.before = (call) => {
    if (call.skipped === 2100) throw refused(500);
  };
  await tick();
  expect(repliesOf("grace")).toEqual(["Me too."]);
  expect(repliesOf("ada")).toEqual([]);
  linkedin.before = undefined;
  linkedin.calls = [];
  await run(8 * MINUTE);
  expect(repliesOf("ada")).toEqual(["Tell me more."]);
  // One read for what is new, one for what was left.
  expect(calls("inbox")).toHaveLength(2);
});

test("older messages that can never be read are given up on after three tries, and new replies come in all along", async () => {
  office();
  inUse();
  messaged("ada");
  messaged("grace");
  lastChecked(5 * HOUR);
  leadWrites("ada", "Tell me more.", "sender", now() - 3 * HOUR);
  busyInbox();
  linkedin.before = (call) => {
    if (call.skipped === 2000) throw refused(500);
  };
  await run(40 * MINUTE);
  const failed = logged("campaign").filter((entry) => entry.message?.startsWith("Reply sync failed"));
  expect(failed).toHaveLength(3);
  expect(repliesOf("ada")).toEqual([]);
  linkedin.before = undefined;
  linkedin.calls = [];
  leadWrites("grace", "Me too.");
  await run(8 * MINUTE);
  expect(repliesOf("grace")).toEqual(["Me too."]);
  expect(calls("inbox").length).toBeLessThanOrEqual(2);
});

test("one reply that cannot be stored keeps nobody else's back, and is stored once that works again", async () => {
  office();
  inUse();
  for (const id of ["ada", "grace", "zoe"]) messaged(id);
  hooks.beforeWrite = (path) => {
    if (path === "conversations/w-ada") throw new Error("The document is too large.");
  };
  leadWrites("ada", "Tell me more.");
  leadWrites("ada", "Are you there?");
  leadWrites("grace", "Me too.");
  await run(HOUR);
  expect(repliesOf("grace")).toEqual(["Me too."]);
  hooks.beforeWrite = undefined;
  await run(10 * MINUTE);
  expect(repliesOf("ada")).toEqual(["Tell me more.", "Are you there?"]);

  // One that never works holds the read position for a day, not for ever.
  hooks.beforeWrite = (path) => {
    if (path === "conversations/w-zoe") throw new Error("The document is too large.");
  };
  leadWrites("zoe", "Hello?");
  await run(DAY + HOUR);
  expect(Number(stored<{ readUpTo: number }>("automationLocks", "task-reply-sync-sender")?.readUpTo)).toBeGreaterThan(now() - HOUR);
});

test("while the inbox cannot be read, nobody who answered gets the next message", async () => {
  office();
  inUse();
  for (const id of ["ada", "grace"]) {
    messaged(id);
    acceptsInvite(id);
    change("campaignEnrollments", `c-${id}`, { currentStepIndex: 4, nextActionAt: iso(6 * HOUR) });
  }
  await tick();
  linkedin.before = (call) => {
    if (call.operation === "inbox") throw refused(502);
  };
  advance(MINUTE);
  leadWrites("ada", "No, please stop.");
  await run(2 * DAY);
  expect(answersTo("ada")).toHaveLength(0);
  expect(answersTo("grace")).toHaveLength(1);
  // Her chat need not be opened every few minutes for that.
  expect(calls("history").length).toBeLessThanOrEqual(10);
}, 30_000);

test("an older message that is read late does not bring the AI back to someone who has refused since", async () => {
  office();
  inUse();
  messaged("ada");
  model.classify = async (input) =>
    classified((input as { latestInbound: string }).latestInbound.startsWith("Please stop")
      ? { intent: "negative", confidence: 0.95 }
      : { intent: "warm", confidence: 0.9 })();
  lastChecked(5 * HOUR);
  leadWrites("ada", "What does it do?", "sender", now() - 3 * HOUR);
  busyInbox();
  leadWrites("ada", "Please stop writing to me.");
  await run(HOUR);
  expect(answersTo("ada")).toHaveLength(0);
  expect(rowOf("c", "ada").status).toBe("stopped");
  expect(stored<Conversation>("conversations", "w-ada")?.replyIntent).toBe("negative");
});

// ---- Taking old invites back ----

test("an account used in several workspaces takes invites back by the most careful setting among them", async () => {
  workspace("w", { settings: { inviteWithdrawAfterDays: 28 } });
  workspace("second", { ownerId: "w", settings: { inviteWithdrawAfterDays: 56 } });
  account("sender", "w");
  invitePending("ada", now() - 40 * DAY);
  invitePending("grace", now() - 60 * DAY);
  await tick();
  expect(isPending("ada")).toBe(true);
  expect(isPending("grace")).toBe(false);
});

test("a workspace that never takes invites back decides for the whole LinkedIn account", async () => {
  workspace("w");
  workspace("second", { ownerId: "w", settings: { inviteWithdrawAfterDays: 0 } });
  account("sender", "w");
  invitePending("ada", now() - 90 * DAY);
  await run(6 * HOUR);
  expect(linkedin.withdrawn).toHaveLength(0);
});

test("so does a workspace of another login that connected the same LinkedIn account", async () => {
  workspace("w");
  workspace("other", { settings: { inviteWithdrawAfterDays: 0 } });
  account("sender", "w");
  account("sender-of-other", "other", { accountId: ownAccountId("sender") });
  invitePending("ada", now() - 90 * DAY);
  await run(6 * HOUR);
  expect(linkedin.withdrawn).toHaveLength(0);
});

test("still true: an account of its own takes back what is older than its own setting", async () => {
  workspace("w");
  workspace("other", { settings: { inviteWithdrawAfterDays: 0 } });
  account("sender", "w");
  account("another", "other");
  invitePending("ada", now() - 29 * DAY);
  invitePending("grace", now() - 27 * DAY);
  await tick();
  expect(linkedin.withdrawn.map((invite) => invite.to)).toEqual([memberId("ada")]);
});

test("one invite LinkedIn will not take back does not keep all the later ones waiting", async () => {
  workspace("w");
  account("sender", "w");
  people(5).forEach((id, index) => invitePending(id, now() - (60 - index) * DAY));
  linkedin.before = (call) => {
    if (call.operation === "withdraw" && call.person === memberId("person000")) throw refused(400);
  };
  await tick();
  expect(linkedin.withdrawn.map((invite) => invite.to)).toEqual(members(people(4, 1)));
  expect(logged("campaign").map((entry) => entry.status)).toEqual(["error"]);
});

test("three refusals in a row end the round, because then the account has a problem and not one invite", async () => {
  workspace("w");
  account("sender", "w");
  people(8).forEach((id, index) => invitePending(id, now() - (60 - index) * DAY));
  const refusedPeople = members(["person000", "person002", "person003", "person004"]);
  linkedin.before = (call) => {
    if (call.operation === "withdraw" && refusedPeople.includes(call.person!)) throw refused(500);
  };
  await tick();
  expect(linkedin.withdrawn.map((invite) => invite.to)).toEqual([memberId("person001")]);
  expect(calls("withdraw")).toHaveLength(5);
});

test("invites LinkedIn never takes back do not stop the ones behind them", async () => {
  workspace("w");
  account("sender", "w");
  people(8).forEach((id, index) => invitePending(id, now() - (60 - index) * DAY));
  const stuck = members(people(3));
  linkedin.before = (call) => {
    if (call.operation === "withdraw" && stuck.includes(call.person!)) throw refused(404);
  };
  await run(5 * HOUR);
  expect(linkedin.withdrawn.map((invite) => invite.to)).toEqual(members(people(5, 3)));
});

// ---- What it costs ----

test("a quiet account LinkedIn refuses is not asked every five minutes", async () => {
  office();
  linkedin.before = () => {
    throw refused(403);
  };
  await run(DAY);
  expect(calls("inbox").length).toBeLessThanOrEqual(100);
  linkedin.before = undefined;
  await run(20 * MINUTE);
  linkedin.calls = [];
  await run(HOUR);
  expect(calls("inbox")).toHaveLength(1);
});

test("still true: an ordinary account costs a look or two at each list, and a quiet one is checked hourly and twice a day", async () => {
  office();
  invited("ada");
  invitePending("ada");
  await tick();
  expect([calls("inbox").length, calls("connections").length, calls("sent invites").length]).toEqual([1, 1, 2]);
  linkedin.calls = [];
  await run(12 * HOUR - 2 * MINUTE);
  expect(calls("inbox")).toHaveLength(11);
  expect(calls("connections")).toHaveLength(0);
  await run(10 * MINUTE);
  expect(calls("connections")).toHaveLength(1);
});
