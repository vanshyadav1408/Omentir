import { beforeEach, describe, expect, test } from "bun:test";
import type { DailyDigestStats } from "@/lib/daily-digest";
import indexFile from "../../../firestore.indexes.json";
import {
  acceptsInvite,
  account,
  agent,
  AI_STEPS,
  campaign,
  change,
  DAY,
  emailAnswers,
  emails,
  events,
  hooks,
  HOUR,
  iso,
  lead,
  leadWrites,
  linkedin,
  loadScheduler,
  MINUTE,
  now,
  rowOf,
  rows,
  run,
  seed,
  startWorld,
  stored,
  tick,
  timedOut,
  workspace,
} from "./test-scheduler";
import type { AutomationRun, CampaignStep, ConversationMessage, LinkedInAccount, Workspace } from "./types";

const automation = await loadScheduler();
const { buildOutreachEvent } = await import("./outreach-events");
const { findLeadForWorkspace, stopLeadOutreach, getLinkedInAccountForWorkspace, listLinkedInAccounts } = await import("./data");
const { processInboundMessage } = await import("./inbound");
const { loadAgentStatusFacts, sendingAccount } = await import("./agent-status");
const { getLeadOutreach, listScheduledActions, saveScheduledMessageEdit } = await import("./scheduled-actions");
const { loadLinkedInHealth } = await import("./linkedin-health");

beforeEach(() => startWorld());

// The AI ends a sequence nobody answers with its third message.
const THREE_AI_MESSAGES: CampaignStep[] = [
  ...AI_STEPS,
  { id: "wait-more", type: "wait", delayMinutes: 60 },
  { id: "third", type: "message", messageTemplate: "" },
];

// The tests start on a Monday at 10:00, an hour after the digest is due.
function workspaceWithDigest(id = "w") {
  workspace(id, { notificationEmail: `owner-${id}@example.com`, settings: { dailyDigestEmailEnabled: true } });
}

const digests = () => emails.filter((email) => email.kind === "digest");
const digestStats = () => digests().at(-1)?.input.stats as DailyDigestStats;
const logged = () => rows<AutomationRun>("automationRuns").map((line) => line.message);

function logLine(id: string, message: string, createdAt: string, workspaceId = "w") {
  seed("automationRuns", id, { id, workspaceId, kind: "campaign", status: "completed", message, createdAt });
}

// What the reply check does with a new message from a lead.
async function answers(leadId: string, body: string) {
  await processInboundMessage({
    workspaceId: "w",
    lead: (await findLeadForWorkspace({ workspaceId: "w", leadId }))!,
    account: await getLinkedInAccountForWorkspace("w", "sender"),
    body,
    senderName: `${leadId} Lead`,
    providerMessageId: leadWrites(leadId, body),
    providerCreatedAt: iso(),
  });
}

describe("what the daily digest counts", () => {
  test("an invite and a message the owner sent with Run now are in the summary", async () => {
    workspaceWithDigest();
    account("sender", "w");
    campaign("c", "w");
    lead("ada", "c", { nextActionAt: iso(5 * DAY) });
    lead("grace", "c", { status: "connected", currentStepIndex: 2, nextActionAt: iso(5 * DAY) }, { outreachStatus: "connected" });
    acceptsInvite("grace");

    expect(await automation.executeScheduledActionNow("w", "c-ada")).toBe("connection");
    startNextSlot();
    expect(await automation.executeScheduledActionNow("w", "c-grace")).toBe("message");
    await tick();

    expect(digestStats()).toMatchObject({ invitesSent: 1, messagesSent: 1 });
  });

  test("an AI reply the owner sent with Run now is a message in the summary", async () => {
    workspaceWithDigest();
    account("sender", "w");
    campaign("c", "w");
    lead("ada", "c", { status: "message_sent", currentStepIndex: 3, nextActionAt: iso(5 * DAY) }, { outreachStatus: "messaged" });
    acceptsInvite("ada");
    await answers("ada", "Sounds interesting, tell me more");

    expect(await automation.executeScheduledActionNow("w", "c-ada")).toBe("ai-reply");
    await tick();

    expect(digestStats().messagesSent).toBe(1);
  });

  test("the last message of an AI sequence is counted, and only once", async () => {
    workspaceWithDigest();
    account("sender", "w");
    campaign("c", "w", { steps: THREE_AI_MESSAGES });
    lead("ada", "c", { status: "message_sent", currentStepIndex: 6 }, { outreachStatus: "messaged" });
    acceptsInvite("ada");

    await tick();

    expect(linkedin.messages).toHaveLength(1);
    expect(rowOf("c", "ada").status).toBe("stopped");
    expect(digestStats().messagesSent).toBe(1);
  });

  test("an invite accepted after Omentir gave up on it is an accepted connection", async () => {
    workspaceWithDigest();
    account("sender", "w");
    campaign("c", "w");
    lead(
      "ada", "c",
      { status: "stopped", currentStepIndex: 1, inviteExpired: true, connectionSentAt: iso(-30 * DAY) },
      { outreachStatus: "invited" },
    );
    acceptsInvite("ada");

    await tick();

    expect(logged()).toContain("Stored late connection approval from ada Lead (acceptance sweep).");
    expect(digestStats().connectionsAccepted).toBe(1);
  });

  test("a lead who accepts and answers in one go is an accepted connection as well as a reply", async () => {
    workspaceWithDigest();
    account("sender", "w");
    campaign("c", "w");
    lead(
      "ada", "c",
      { status: "connection_sent", currentStepIndex: 1, connectionSentAt: iso(-2 * DAY), nextActionAt: iso(19 * DAY) },
      { outreachStatus: "invited" },
    );
    acceptsInvite("ada");
    // Omentir reads the reply before it looks for accepted invites.
    await answers("ada", "Happy to connect. What do you do?");
    // The bench keeps these in a list. Production writes them to the database.
    for (const input of events) {
      const { id, event } = buildOutreachEvent(input);
      seed("outreachEvents", id, event);
    }
    await tick();

    expect(digestStats()).toMatchObject({ connectionsAccepted: 1, repliesReceived: 1 });
  });

  test("an install that keeps no outreach events still counts accepted connections from its log", async () => {
    workspaceWithDigest();
    account("sender", "w");
    campaign("c", "w");
    lead(
      "ada", "c",
      { status: "connection_sent", currentStepIndex: 1, connectionSentAt: iso(-2 * DAY), nextActionAt: iso(19 * DAY) },
      { outreachStatus: "invited" },
    );
    acceptsInvite("ada");

    await tick();

    expect(rows("outreachEvents")).toHaveLength(0);
    expect(digestStats().connectionsAccepted).toBe(1);
  });

  test("new leads are counted by the day they came in, however many the workspace already has", async () => {
    workspaceWithDigest();
    for (let index = 0; index < 2100; index += 1) {
      seed("leads", `a-${index}`, { id: `a-${index}`, workspaceId: "w", groupIds: ["g"], createdAt: iso(-3 * DAY), updatedAt: iso(-3 * DAY) });
    }
    for (const id of ["z-1", "z-2", "z-3"]) {
      seed("leads", id, { id, workspaceId: "w", groupIds: ["g"], createdAt: iso(-HOUR), updatedAt: iso(-HOUR) });
    }
    seed("leads", "other", { id: "other", workspaceId: "someone-else", groupIds: ["g"], createdAt: iso(-HOUR), updatedAt: iso(-HOUR) });

    await tick();

    expect(digestStats().newLeads).toBe(3);
  });

  // Tried every hour, their lines filled the 2,000 the summary reads, and it
  // told an owner whose other account sent all day that it sent nothing.
  test("leads of a disconnected sender do not crowd out what the other one sent", async () => {
    workspaceWithDigest();
    account("good", "w");
    account("bad", "w", { status: "disconnected" });
    campaign("c", "w", { linkedInAccountId: "good", senderAccountIds: ["good", "bad"] });
    lead("ada", "c", { linkedInAccountId: "good", nextActionAt: iso(HOUR) });
    for (let index = 0; index < 90; index += 1) {
      lead(`b${index}x`, "c", { linkedInAccountId: "bad", nextActionAt: iso(-HOUR) });
    }
    await run(DAY);
    expect(linkedin.invites).toHaveLength(1);
    expect(logged().filter((line) => line.includes("missing-account")).length).toBeLessThanOrEqual(3);
    expect(digestStats().invitesSent).toBe(1);
  });

  test("the digest still goes out while the index behind the new lead count is being built", async () => {
    workspaceWithDigest();
    seed("leads", "ada", { id: "ada", workspaceId: "w", groupIds: ["g"], createdAt: iso(-HOUR), updatedAt: iso(-HOUR) });
    seed("leads", "grace", { id: "grace", workspaceId: "w", groupIds: ["g"], createdAt: iso(-3 * DAY), updatedAt: iso(-3 * DAY) });
    const [index] = indexFile.indexes.splice(indexFile.indexes.findIndex(({ collectionGroup }) => collectionGroup === "leads"), 1);
    try {
      await tick();
    } finally {
      indexFile.indexes.push(index);
    }

    expect(digestStats().newLeads).toBe(1);
  });

  test("a workspace with a long history gets the counts of its last day, not of any 500 lines", async () => {
    workspaceWithDigest();
    for (let index = 0; index < 600; index += 1) {
      logLine(`a-${index}`, "Enrollment old campaign c lead l -> connection", iso(-3 * DAY));
    }
    logLine("z-1", "Enrollment new campaign c lead l -> connection", iso(-HOUR));

    await tick();

    expect(digestStats().invitesSent).toBe(1);
  });
});

describe("a digest the mail service answers in its own way", () => {
  test("an address that can take no mail is not tried again on every tick and not reported as sent", async () => {
    workspaceWithDigest();
    emailAnswers.set("digest", () => ({ notSent: "recipient_suppressed" }));

    await run(10 * MINUTE);

    expect(digests()).toHaveLength(1);
    expect(logged()).not.toContainEqual(expect.stringContaining("Sent daily digest"));
    expect(logged()).toContain("Daily digest for 2026-12-28 was not sent. owner-w@example.com cannot receive mail.");
  });

  test("a digest that went out although its answer was lost is reported as sent on the next try", async () => {
    workspaceWithDigest();
    emailAnswers.set("digest", () => ({ notSent: "idempotency_key_reused" }));

    await tick();

    expect(logged()).toContain("Sent daily digest for 2026-12-28 to owner-w@example.com.");
  });
});

describe("the pass that ends expired plans", () => {
  const expired = { status: "active", plan: "solo", provider: "whop", currentPeriodEnd: "" } as const;

  test("one workspace that cannot be saved does not keep the expired plans after it alive", async () => {
    for (const id of ["a", "b"]) {
      workspace(id, { billing: { ...expired, currentPeriodEnd: iso(-10 * DAY), updatedAt: iso(-10 * DAY) } });
      account(`sender-${id}`, id);
    }
    hooks.beforeWrite = (path) => {
      if (path === "workspaces/a") throw new Error("The database is busy.");
    };

    await tick();

    expect(stored<Workspace>("workspaces", "b")?.billing?.status).toBe("expired");
    expect(stored<LinkedInAccount>("linkedinAccounts", "sender-b")?.status).not.toBe("connected");
  });
});

describe("what the agent card says comes next", () => {
  const cardFacts = async () => (await loadAgentStatusFacts(stored<Workspace>("workspaces", "w")!)).a;

  // Leads that are finished keep the time of their last step.
  function busyCampaign() {
    workspace("w");
    account("sender", "w");
    agent("a", "w");
    campaign("a", "w");
    for (let index = 0; index < 30; index += 1) {
      lead(`stopped-${index}`, "a", { status: "stopped", nextActionAt: iso(-HOUR) });
      lead(`answered-${index}`, "a", { status: "replied", nextActionAt: iso(HOUR) });
      lead(`invited-${index}`, "a", { status: "connection_sent", currentStepIndex: 1, nextActionAt: iso(HOUR) });
    }
    lead("ada", "a", { nextActionAt: iso(2 * HOUR) });
  }

  test("a run of finished leads does not hide the invite that is queued behind them", async () => {
    busyCampaign();

    expect((await cardFacts()).nextSend).toEqual({ kind: "invite", at: iso(2 * HOUR) });
  });

  test("an invite that is parked for another, paused agent of the same group is not named as the next one", async () => {
    busyCampaign();
    lead("parked", "a", { nextActionAt: iso(HOUR), pausedDeferredAt: iso(-HOUR) });

    expect((await cardFacts()).nextSend).toEqual({ kind: "invite", at: iso(2 * HOUR) });
  });

  test("with AI follow-up off in Settings, only a second message the owner wrote is named", async () => {
    busyCampaign();
    workspace("w", { settings: { aiFollowUpEnabled: false } });
    change("campaigns", "a", { steps: AI_STEPS });
    const followUp = { status: "message_sent", currentStepIndex: 4, nextActionAt: iso(HOUR) } as const;
    lead("grace", "a", followUp);
    expect((await cardFacts()).nextSend).toEqual({ kind: "invite", at: iso(2 * HOUR) });

    lead("mary", "a", { ...followUp, messageEdits: { [AI_STEPS[4].id]: "One more thing, Mary" } });
    expect((await cardFacts()).nextSend).toEqual({ kind: "message", at: iso(HOUR) });
  });

  test("the card still loads while the index behind its next send is being built", async () => {
    busyCampaign();
    lead("grace", "a", { status: "message_sent", currentStepIndex: 3, nextActionAt: iso(-2 * HOUR) });
    const at = indexFile.indexes.findIndex(({ fields }) =>
      fields.map(({ fieldPath }) => fieldPath).join() === "workspaceId,campaignId,status,nextActionAt");
    const [index] = indexFile.indexes.splice(at, 1);
    try {
      expect((await cardFacts()).nextSend).toEqual({ kind: "message", at: iso(-2 * HOUR) });
    } finally {
      indexFile.indexes.push(index);
    }
  });
});

describe("a queue that is held", () => {
  function twoAgents() {
    account("sender", "w");
    for (const id of ["a", "b"]) {
      agent(id, "w");
      campaign(id, "w");
      lead(`lead-${id}`, id, { nextActionAt: iso(2 * HOUR) }, { sourceAgentId: id });
    }
  }
  const queued = async () => (await listScheduledActions("w")).map((action) => action.lead?.id);
  // The next step stays, for its Stop button, but with no time on any step.
  const showsHeld = async (why: string) => {
    const { actions, summary } = await getLeadOutreach("w", "lead-a");
    expect(actions).toMatchObject([{ held: true, canRunNow: false, blockedReason: why }]);
    expect(summary?.detail).toBe(why);
    expect(summary?.timeline.map((item) => [item.status, item.at])).toEqual([
      ["scheduled", undefined], ["upcoming", undefined], ["upcoming", undefined],
    ]);
  };

  test("a paused agent's leads get no send time, because none of it goes out", async () => {
    workspace("w");
    twoAgents();
    change("agents", "a", { status: "paused" });

    expect(await queued()).toEqual(["lead-b"]);
    await showsHeld("The agent is paused. Outreach continues when you resume it.");
  });

  test("with outreach off in Settings no lead gets a send time, and the panel says why", async () => {
    workspace("w", { settings: { outreachPaused: true } });
    twoAgents();

    expect(await queued()).toEqual([]);
    await showsHeld("Outreach is off in Settings. It continues when you turn it on.");
  });

  test("a message can be rewritten and a person stopped before the agent is turned on again", async () => {
    workspace("w");
    twoAgents();
    change("campaignEnrollments", "a-lead-a", { status: "connected", currentStepIndex: 2 });
    change("leads", "lead-a", { outreachStatus: "connected" });
    change("agents", "a", { status: "paused" });

    // The panel has its editor and its Stop button on this action.
    const [{ id, editableMessage }] = (await getLeadOutreach("w", "lead-a")).actions;
    await saveScheduledMessageEdit("w", id, editableMessage!.stepId, "Written while paused");
    const [{ message }] = (await getLeadOutreach("w", "lead-a")).actions;
    expect(message).toBe("Written while paused");
  });

  test("a lead whose outreach is over still reads as over while everything else is held", async () => {
    workspace("w", { settings: { outreachPaused: true } });
    twoAgents();
    change("campaignEnrollments", "a-lead-a", { status: "stopped", currentStepIndex: 5 });
    change("leads", "lead-a", { outreachStatus: "messaged" });

    expect((await getLeadOutreach("w", "lead-a")).summary?.detail).toBe(
      "The sequence ended with no reply yet. Nothing else is scheduled.",
    );
  });
});

describe("a send whose answer was lost", () => {
  const CHECKS_FIRST = "LinkedIn did not confirm the last attempt. Omentir checks before sending again.";
  const shown = async () => {
    const { actions, summary } = await getLeadOutreach("w", "l");
    return [actions[0]?.blockedReason, summary?.detail];
  };

  beforeEach(() => {
    workspace("w");
    account("sender", "w");
    campaign("c", "w");
  });

  test("the lead panel says it is looked up first, not that it failed and is sent again", async () => {
    lead("l", "c");
    linkedin.after = () => {
      throw timedOut();
    };
    await tick();

    expect(linkedin.invites).toHaveLength(1);
    expect(await shown()).toEqual([CHECKS_FIRST, CHECKS_FIRST]);
  });

  test("a row an older version parked after such a send says the same, because it is looked up too", async () => {
    lead("l", "c", { status: "error", lastError: "Unconfirmed provider send: fetch failed" });

    expect(await shown()).toEqual([CHECKS_FIRST, CHECKS_FIRST]);
  });

  test("a send that is under way is not called lost before its time is up", async () => {
    const claim = { kind: "connection", stepIndex: 0, startedAt: iso(-1 * MINUTE) } as const;
    lead("l", "c", { pendingAction: claim });
    expect((await shown())[0]).toBe("This action is already being processed.");

    // The server stopped in the middle of it, so no error was ever written.
    change("campaignEnrollments", "c-l", { pendingAction: { ...claim, startedAt: iso(-20 * MINUTE) } });
    expect(await shown()).toEqual([CHECKS_FIRST, CHECKS_FIRST]);
  });
});

describe("what the API says about a lead that is still in a sequence", () => {
  const told = async (leadId: string) => {
    const { detail, timeline } = (await getLeadOutreach("w", leadId)).summary!;
    return [detail, ...timeline.map((item) => item.status)];
  };

  test("not that the sequence ended or that a step was not sent, while its next step is queued", async () => {
    workspace("w");
    account("sender", "w");
    campaign("c", "w");
    lead("new", "c", { nextActionAt: iso(HOUR) });
    lead("invited", "c", { status: "connection_sent", currentStepIndex: 1, connectionSentAt: iso(-1 * DAY) }, { outreachStatus: "invited" });
    lead("messaged", "c", {
      status: "message_sent", currentStepIndex: 4, connectionSentAt: iso(-3 * DAY), nextActionAt: iso(DAY),
    }, { outreachStatus: "messaged" });

    expect(await told("new")).toEqual(["The next step is scheduled.", "scheduled", "upcoming", "upcoming"]);
    expect(await told("invited")).toEqual([
      "The connection must be accepted before this message can be sent.", "completed", "waiting", "upcoming",
    ]);
    expect(await told("messaged")).toEqual(["The next step is scheduled.", "completed", "completed", "scheduled"]);
  });
});

describe("a failure that is over", () => {
  const RATE_LIMITED = "LinkedIn request failed: 429 errors/too_many_requests";
  const shown = async () => {
    const { actions, summary } = await getLeadOutreach("w", "l");
    return [actions[0]?.blockedReason, summary?.detail];
  };

  beforeEach(() => {
    workspace("w");
    account("sender", "w");
    campaign("c", "w");
  });

  test("a rate limit is no longer shown once the lead has an ordinary place in the queue again", async () => {
    lead("l", "c", { lastError: RATE_LIMITED, updatedAt: iso(-3 * DAY), nextActionAt: iso(60 * DAY) });

    expect(await shown()).toEqual([undefined, "The next step is scheduled."]);
  });

  test("a failure that is tried again within the day is still shown", async () => {
    lead("l", "c", { lastError: RATE_LIMITED, updatedAt: iso(), nextActionAt: iso(DAY) });

    const failed = `The last attempt failed and will retry at the scheduled time: ${RATE_LIMITED}`;
    expect(await shown()).toEqual([failed, failed]);
  });
});

describe("which steps the lead panel lists as sent", () => {
  const sentAt = [iso(-9 * DAY), iso(-7 * DAY), iso(-5 * DAY)];
  function transcript(messages: Partial<ConversationMessage>[]) {
    seed("conversations", "w-ada", {
      id: "w-ada", workspaceId: "w", leadId: "ada", userId: "w", status: "open", createdAt: iso(-9 * DAY), updatedAt: iso(),
      messages: messages.map((message, index) => ({
        id: `m-${index}`, direction: "outbound", outboundSource: "automation", senderName: "Grace", body: "Hi", ...message,
      })),
    });
  }
  const listed = (timeline?: { id: string; status: string; at?: string }[]) =>
    timeline?.map((item) => [item.id, item.status, item.at]);

  beforeEach(() => {
    workspace("w");
    account("sender", "w");
  });

  // Such a row kept the number of the message it had just sent.
  const endedBeforeTheUpdate = {
    currentStepIndex: 6,
    connectionSentAt: iso(-10 * DAY),
    createdAt: iso(-11 * DAY),
    lastError: "AI sequence finished after 3 messages; outreach stopped for this lead.",
  };

  test("the last AI message, although the row of a sequence that ended earlier still points at it", async () => {
    campaign("c", "w", { steps: THREE_AI_MESSAGES });
    lead("ada", "c", { ...endedBeforeTheUpdate, status: "stopped" }, { outreachStatus: "messaged" });
    transcript(sentAt.map((createdAt) => ({ createdAt })));

    expect(listed((await getLeadOutreach("w", "ada")).summary?.timeline)).toEqual([
      ["connect", "completed", iso(-10 * DAY)],
      ["first", "completed", sentAt[0]],
      ["second", "completed", sentAt[1]],
      ["third", "completed", sentAt[2]],
    ]);
  });

  test("the last AI message is not called stopped once the lead has answered it", async () => {
    campaign("c", "w", { steps: THREE_AI_MESSAGES });
    lead("ada", "c", { ...endedBeforeTheUpdate, status: "reply_received" }, { outreachStatus: "replied" });
    transcript([...sentAt.map((createdAt) => ({ createdAt })), { direction: "inbound", createdAt: iso(-1 * HOUR) }]);

    const { actions, summary } = await getLeadOutreach("w", "ada");
    for (const timeline of [actions[0].timeline, summary?.timeline]) {
      expect(listed(timeline)?.slice(-2)).toEqual([
        ["third", "completed", sentAt[2]],
        ["lead-replied", "completed", iso(-1 * HOUR)],
      ]);
    }
  });

  test("an invite or a message that was on its way when the owner pressed Stop", async () => {
    campaign("c", "w");
    lead("ada", "c");
    account("sender-2", "w");
    campaign("d", "w", { linkedInAccountId: "sender-2" });
    lead("bo", "d", { status: "connected", currentStepIndex: 2 }, { outreachStatus: "connected" });
    acceptsInvite("bo", "sender-2");
    linkedin.after = async ({ operation }) => {
      if (operation === "invite") await stopLeadOutreach("w", "ada");
      if (operation === "message") await stopLeadOutreach("w", "bo");
    };
    await tick();
    expect([linkedin.invites.length, linkedin.messages.length]).toEqual([1, 1]);

    const reached = async (leadId: string) => {
      const { stage, timeline } = (await getLeadOutreach("w", leadId)).summary!;
      return [stage, ...timeline.map((item) => item.status)];
    };
    expect(await reached("ada")).toEqual([1, "completed", "cancelled", "cancelled"]);
    expect(await reached("bo")).toEqual([3, "completed", "completed", "cancelled"]);
  });

  test("not a message that was never sent, whatever the owner or an earlier agent wrote", async () => {
    const statuses = async () => (await getLeadOutreach("w", "ada")).summary?.timeline.map((item) => item.status);
    campaign("c", "w", { steps: THREE_AI_MESSAGES });
    lead("ada", "c", { ...endedBeforeTheUpdate, status: "stopped", currentStepIndex: 4 }, { outreachStatus: "messaged" });
    transcript([{ createdAt: sentAt[0] }, { createdAt: sentAt[1], outboundSource: "manual" }]);
    expect(await statuses()).toEqual(["completed", "completed", "cancelled", "cancelled"]);

    campaign("later", "w", { steps: THREE_AI_MESSAGES.slice(2), groupId: "group-c" });
    lead("ada", "later", { status: "stopped", createdAt: iso(-1 * DAY), updatedAt: iso(MINUTE) });
    transcript(sentAt.map((createdAt) => ({ createdAt })));
    expect(await statuses()).toEqual(["cancelled", "cancelled", "cancelled"]);
  });
});

describe("after a LinkedIn account was disconnected", () => {
  // Ada's campaign sent 20 invites that nobody accepted, then her account went.
  function adaIsGone() {
    workspace("w");
    account("ada", "w", { displayName: "Ada", status: "disconnected" });
    account("grace", "w", { displayName: "Grace", createdAt: iso(-60 * DAY) });
    campaign("c", "w", { linkedInAccountId: "ada" });
    for (let index = 0; index < 20; index += 1) {
      lead(`l-${index}`, "c", { status: "connection_sent", currentStepIndex: 1, connectionSentAt: iso(-10 * DAY) });
    }
  }
  const invitesOnCard = async () =>
    Object.fromEntries((await loadLinkedInHealth(stored<Workspace>("workspaces", "w")!))
      .map((card) => [card.linkedInAccountId, card.invitesSentInWindow]));

  test("its invites are not held against a teammate's account health", async () => {
    adaIsGone();

    expect(await invitesOnCard()).toEqual({ grace: 0 });
  });

  test("the agent page names nobody as its sender, not a teammate", async () => {
    adaIsGone();

    expect(await sendingAccount("w", await listLinkedInAccounts("w"), "ada")).toBeNull();
  });

  test("its invites stay on the card of the same person who connected again", async () => {
    adaIsGone();
    account("ada-again", "w", { displayName: "Ada", accountId: stored<LinkedInAccount>("linkedinAccounts", "ada")!.accountId });

    expect(await invitesOnCard()).toEqual({ grace: 0, "ada-again": 20 });
  });
});

function startNextSlot() {
  // The gate between two sends of one account opens again after five minutes.
  seed("actionSpacing", "sender", { lastSentAt: now() - 10 * MINUTE });
}
