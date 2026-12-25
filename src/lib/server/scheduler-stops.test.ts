// Runs against the real scheduler tick, see test-scheduler.ts.
import { beforeEach, describe, expect, mock, test } from "bun:test";
import {
  acceptsInvite, account, advance, agent, AI_STEPS, campaign, change, DAY, emails, HOUR, iso, lead, leadOf, leadWrites,
  events, hooks, linkedin, loadScheduler, memberId, MINUTE, model, ownAccountId, ownerWrites, remove, rowOf, rows, run, seed, startWorld,
  stored, TEMPLATE_STEPS, tick, timedOut, workspace,
} from "./test-scheduler";
import type { Agent, Campaign, CampaignEnrollment, CampaignStep, Workspace } from "./types";

await loadScheduler();
const data = await import("./data");
const { enrollmentBlocksAiReply, OWNER_MESSAGED_OUTREACH_ERROR, USER_STOPPED_OUTREACH_ERROR } = await import("./reply-automation-policy");
const { countRepliedLeads } = await import("@/lib/outreach-stage");
// The app's own form action, run as the signed-in owner of workspace "w".
mock.module("./auth", () => ({ auth: async () => ({ userId: "w" }), currentUser: async () => null }));
const activeWorkspace = await import("./active-workspace");
mock.module("./active-workspace", () => ({
  ...activeWorkspace,
  resolveActiveWorkspaceAccess: async () => ({ workspace: stored("workspaces", "w"), role: "owner" }),
}));
const cache = await import("next/cache");
mock.module("next/cache", () => ({ ...cache, revalidatePath: () => undefined }));
const navigation = await import("next/navigation");
mock.module("next/navigation", () => ({ ...navigation, redirect: () => undefined }));
const { updateAgentAction } = await import("@/app/actions");
const { updateAgentResource } = await import("./agent-api-operations");
const { runScheduledActionNowResource } = await import("./agent-api-actions");
const { campaignActionsFromSteps } = await import("./campaign-sequence");
const { listScheduledActions } = await import("./scheduled-actions");
const { manualSequenceValue, seqActionsFromSteps } = await import("@/app/(app)/agents/new/manual-sequence");

// What the app posts when the owner saves the form of an agent.
function saveForm(agentId: string, linkedInAccountId: string, extra: Record<string, string | string[]> = {}) {
  const { name, targetGroupName, prompt, filters } = stored<Agent>("agents", agentId)!;
  const form = new FormData();
  for (const [field, value] of Object.entries({
    agentId, name, groupName: targetGroupName, mode: "signals", prompt, linkedInAccountId,
    senderRotationShown: "on", ...filters, ...extra,
  })) for (const item of [value].flat()) form.append(field, item);
  return updateAgentAction(form);
}
// What an assistant or the API sends.
const saveByAssistant = (agentId: string, change: object) =>
  updateAgentResource({ workspace: stored<Workspace>("workspaces", "w")!, tokenId: "key" }, { agentId, ...change });

const messagesTo = (person: string) => linkedin.messages.filter((message) => message.to === memberId(person));

beforeEach(() => {
  startWorld();
  workspace("w");
  account("sender", "w");
});

// A lead who never answered the first message. The second one is due now.
function messaged(person: string, campaignId = "c") {
  acceptsInvite(person);
  lead(person, campaignId, {
    status: "message_sent", currentStepIndex: 4, connectionSentAt: iso(-3 * DAY),
  }, { outreachStatus: "messaged" });
}

describe("Stop outreach", () => {
  test("somebody the AI is talking to gets no more answers once the owner presses Stop", async () => {
    workspace("w", { notificationEmail: "owner@example.com" });
    campaign("c", "w");
    acceptsInvite("ada");
    lead("ada", "c", {
      status: "replied", currentStepIndex: 3, connectionSentAt: iso(-3 * DAY), nextActionAt: iso(DAY),
    }, { outreachStatus: "replied" });

    const stopped = await data.stopLeadOutreach("w", "ada");
    leadWrites("ada", "Sure, tell me more.");
    await run(HOUR);

    expect(messagesTo("ada")).toEqual([]);
    expect(stopped).toBe(1);
    expect(rowOf("c", "ada").lastError).toBe(USER_STOPPED_OUTREACH_ERROR);
    // The owner took over, so they have to hear about the answer.
    expect(emails).toMatchObject([{ kind: "reply" }]);
    // They did reply, and the totals still say so.
    expect(leadOf("ada").outreachStatus).toBe("replied");
  });

  // Until 2026 a later write could take the reply off the lead again, and then
  // their place in the campaign is all that still tells of it.
  for (const how of ["Stop", "deleting the agent", "leads only"]) {
    test(`somebody who replied still counts as a reply after ${how}`, async () => {
      agent("c", "w");
      // Fills the same lead group, which stays when the first one is deleted.
      agent("other", "w", { targetGroupId: "group-c" });
      campaign("c", "w");
      lead("ada", "c", { status: "replied", currentStepIndex: 3, connectionSentAt: iso(-3 * DAY) }, {
        sourceAgentId: "c", outreachStatus: "messaged",
      });
      if (how === "Stop") await data.stopLeadOutreach("w", "ada");
      else if (how === "leads only") await data.setAgentLeadsOnly("w", "c", true);
      else await data.deleteAgent("w", "c");

      expect(countRepliedLeads(await data.listLeads("w"), await data.listCampaignEnrollments("w"))).toBe(1);
      expect(enrollmentBlocksAiReply(rowOf("c", "ada"))).toBe(true);
    });
  }

  test("a lead stopped after the last message is not answered by the AI when they write weeks later", async () => {
    campaign("c", "w");
    acceptsInvite("ada");
    lead("ada", "c", {
      status: "stopped", currentStepIndex: 5, connectionSentAt: iso(-9 * DAY),
      lastError: "AI sequence finished after 3 messages; outreach stopped for this lead.",
    }, { outreachStatus: "messaged" });

    const stopped = await data.stopLeadOutreach("w", "ada");
    leadWrites("ada", "Sorry, only seeing this now.");
    await run(HOUR);

    expect(messagesTo("ada")).toEqual([]);
    expect(stopped).toBe(1);
  });

  test("a stopped lead who accepts an old invite later is not messaged", async () => {
    campaign("c", "w");
    lead("ada", "c", {
      status: "stopped", inviteExpired: true, currentStepIndex: 1, connectionSentAt: iso(-29 * DAY),
    }, { outreachStatus: "invited" });

    const stopped = await data.stopLeadOutreach("w", "ada");
    acceptsInvite("ada");
    await run(4 * HOUR);

    expect(messagesTo("ada")).toEqual([]);
    expect(rowOf("c", "ada").status).toBe("stopped");
    expect(stopped).toBe(1);
  });

  test("a sequence that ended long ago keeps its date, so an old message does not count as one of today", async () => {
    campaign("c", "w");
    const ended = iso(-40 * DAY);
    lead("ada", "c", { status: "replied", currentStepIndex: 3, updatedAt: ended }, { outreachStatus: "replied" });
    await data.stopLeadOutreach("w", "ada");
    expect(rowOf("c", "ada")).toMatchObject({ lastError: USER_STOPPED_OUTREACH_ERROR, updatedAt: ended });
  });

  test("pressing Stop twice reports nothing left to stop and keeps the first reason", async () => {
    campaign("c", "w");
    campaign("other", "w");
    messaged("ada");
    lead("ada", "other", { status: "stopped", lastError: OWNER_MESSAGED_OUTREACH_ERROR });
    campaign("third", "w");
    lead("ada", "third", { status: "replied" });

    expect(await data.stopLeadOutreach("w", "ada")).toBe(2);
    expect(await data.stopLeadOutreach("w", "ada")).toBe(0);
    expect(rowOf("other", "ada").lastError).toBe(OWNER_MESSAGED_OUTREACH_ERROR);
  });

  test("Stop during a send whose answer gets lost: our message is not taken for one the owner wrote", async () => {
    campaign("c", "w");
    messaged("ada");
    linkedin.after = async ({ operation }) => {
      if (operation !== "message") return;
      await data.stopLeadOutreach("w", "ada");
      throw timedOut();
    };
    await run(HOUR);

    expect(messagesTo("ada")).toHaveLength(1);
    expect(rowOf("c", "ada")).toMatchObject({
      status: "stopped", lastError: USER_STOPPED_OUTREACH_ERROR, pendingAction: { kind: "message" },
    });
    expect(leadOf("ada").outreachStatus).toBe("messaged");
  });

  test("a lead stopped while their message was about to go gets nothing, and the owner's own message still counts", async () => {
    campaign("c", "w");
    messaged("ada");
    linkedin.before = async ({ operation }) => {
      if (operation === "find chat") await data.stopLeadOutreach("w", "ada");
    };
    await tick();
    linkedin.before = undefined;

    expect(messagesTo("ada")).toEqual([]);
    expect(rowOf("c", "ada")).toMatchObject({ status: "stopped", lastError: USER_STOPPED_OUTREACH_ERROR });
    expect(rowOf("c", "ada")).not.toHaveProperty("pendingAction");
    ownerWrites("ada", "Hi Ada, this is me in person.");
    await run(20 * MINUTE);
    expect(rowOf("c", "ada").lastError).toBe(OWNER_MESSAGED_OUTREACH_ERROR);
  });

  test("a lead stopped while the AI wrote their invite is not invited", async () => {
    campaign("c", "w", { steps: AI_STEPS });
    lead("ada", "c");
    model.note = async () => {
      await data.stopLeadOutreach("w", "ada");
      return "Hi Ada, saw your work on pricing.";
    };
    await tick();

    expect(linkedin.invites).toEqual([]);
    expect(rowOf("c", "ada")).toMatchObject({ status: "stopped", lastError: USER_STOPPED_OUTREACH_ERROR });
    expect(rowOf("c", "ada")).not.toHaveProperty("pendingAction");
  });

  test("Stop during an AI answer lets that answer go out and ends the conversation there", async () => {
    campaign("c", "w");
    messaged("ada");
    leadWrites("ada", "Who are you?");
    linkedin.after = async ({ operation }) => {
      if (operation === "message") await data.stopLeadOutreach("w", "ada");
    };
    await run(HOUR);
    linkedin.after = undefined;
    leadWrites("ada", "And what do you sell?");
    await run(HOUR);

    expect(messagesTo("ada")).toHaveLength(1);
    expect(rowOf("c", "ada")).toMatchObject({ status: "stopped", lastError: USER_STOPPED_OUTREACH_ERROR });
    expect(rowOf("c", "ada")).not.toHaveProperty("pendingAction");
  });
});

describe("An agent switched to leads only", () => {
  // Everyone the agent found, at every stage a person can be in.
  function peopleFoundBy(agentId: string) {
    const found = { sourceAgentId: agentId };
    const contacted = { connectionSentAt: iso(-5 * DAY) };
    lead("waiting", agentId, { nextActionAt: iso(3 * HOUR) }, found);
    lead("invited", agentId, {
      ...contacted, status: "connection_sent", currentStepIndex: 1, nextActionAt: iso(16 * DAY),
    }, { ...found, outreachStatus: "invited" });
    lead("expired", agentId, {
      ...contacted, status: "stopped", inviteExpired: true, currentStepIndex: 1,
    }, { ...found, outreachStatus: "invited" });
    for (const person of ["followed", "answered"]) acceptsInvite(person);
    lead("followed", agentId, {
      ...contacted, status: "message_sent", currentStepIndex: 4, nextActionAt: iso(5 * HOUR),
    }, { ...found, outreachStatus: "messaged" });
    lead("answered", agentId, {
      ...contacted, status: "replied", currentStepIndex: 3, nextActionAt: iso(DAY),
    }, { ...found, outreachStatus: "replied" });
    return ["waiting", "invited", "expired", "followed", "answered"];
  }

  test("nobody it found is contacted again, also when outreach is allowed again before their turn came", async () => {
    agent("c", "w");
    campaign("c", "w");
    const people = peopleFoundBy("c");

    await data.setAgentLeadsOnly("w", "c", true);
    await data.setAgentLeadsOnly("w", "c", false);
    for (const person of ["invited", "expired"]) acceptsInvite(person);
    for (const person of ["followed", "answered"]) leadWrites(person, "Tell me more.");
    await run(8 * HOUR);

    expect(linkedin.invites).toEqual([]);
    expect(linkedin.messages).toEqual([]);
    for (const person of people) {
      expect(rowOf("c", person)).toMatchObject({
        status: person === "answered" ? "replied" : "stopped",
        lastError: "This lead was found by a leads-only agent and must not be messaged automatically.",
      });
    }
    expect(stored("agents", "c")).not.toHaveProperty("leadsOnly");
  });

  test("its people stay stopped when the switch was already on before switching stopped anybody", async () => {
    agent("c", "w", { leadsOnly: true });
    campaign("c", "w");
    peopleFoundBy("c");

    await data.setAgentLeadsOnly("w", "c", false);
    await run(8 * HOUR);

    expect(linkedin.invites).toEqual([]);
    expect(linkedin.messages).toEqual([]);
  });

  test("a message being written at that moment is not sent", async () => {
    agent("c", "w");
    campaign("c", "w", { steps: AI_STEPS });
    messaged("ada");
    change("leads", "ada", { sourceAgentId: "c" });
    model.message = async () => {
      await data.setAgentLeadsOnly("w", "c", true);
      await data.setAgentLeadsOnly("w", "c", false);
      return "Hello Ada, one more thing.";
    };
    await run(HOUR);
    expect(messagesTo("ada")).toEqual([]);
  });

  test("people another agent found, and new ones it finds itself, are contacted as before", async () => {
    agent("c", "w");
    agent("other", "w");
    campaign("c", "w");
    campaign("other", "w");
    lead("grace", "other", {}, { sourceAgentId: "other" });
    await data.setAgentLeadsOnly("w", "c", true);
    await data.setAgentLeadsOnly("w", "c", false);
    lead("mary", "c", {}, { sourceAgentId: "c" });
    await run(HOUR);
    expect(linkedin.invites.map((invite) => invite.to).sort()).toEqual([memberId("grace"), memberId("mary")]);
  });
});

describe("Enrolling the same people twice at once", () => {
  // Leads of the campaign's group that nobody enrolled yet.
  function found(...people: string[]) {
    for (const person of people) {
      lead(person, "c");
      remove("campaignEnrollments", `c-${person}`);
    }
  }
  const enroll = () => data.enrollNewLeadsInCampaign("w", stored<Campaign>("campaigns", "c")!);
  const enrolledEvents = () => events.filter((event) => event.kind === "enrolled").map((event) => event.leadId).sort();

  test("somebody the other run already invited keeps their place in the sequence instead of starting over", async () => {
    campaign("c", "w");
    found("ada", "grace");
    // While this run plans the send times, the other one is done with Ada.
    hooks.afterQuery = (collection) => {
      if (collection !== "campaignEnrollments") return;
      hooks.afterQuery = undefined;
      lead("ada", "c", {
        status: "connection_sent", currentStepIndex: 1, connectionSentAt: iso(), nextActionAt: iso(21 * DAY),
      });
      change("leads", "ada", { outreachStatus: "invited" });
    };
    const enrolled = await enroll();
    await run(HOUR);

    expect(linkedin.invites.map((invite) => invite.to)).toEqual([memberId("grace")]);
    expect(rowOf("c", "ada").status).toBe("connection_sent");
    expect(enrolled).toBe(1);
    expect(enrolledEvents()).toEqual(["grace"]);
  });

  test("each person is enrolled and counted once", async () => {
    campaign("c", "w");
    const people = Array.from({ length: 460 }, (_, index) => `person${String(index).padStart(3, "0")}`);
    found(...people);
    const [first, second] = await Promise.all([enroll(), enroll()]);

    expect(rows<CampaignEnrollment>("campaignEnrollments")).toHaveLength(460);
    expect(first + second).toBe(460);
    expect(enrolledEvents()).toEqual(people);
  });
});

describe("Editing the outreach of an agent", () => {
  // A new connection whose first message the AI prepares now and sends in an hour.
  async function firstMessagePrepared(extra: Partial<Campaign> = {}) {
    campaign("c", "w", { steps: AI_STEPS, ...extra });
    acceptsInvite("ada");
    lead("ada", "c", {
      status: "connected", currentStepIndex: 1, connectionSentAt: iso(-DAY),
    }, { outreachStatus: "connected" });
    model.message = async () => "Written before the edit.";
    await tick();
    model.message = async () => "Written after the edit.";
  }

  test("a new tone or goal also reaches people whose next message was already written", async () => {
    for (const edit of [{ messageTone: "direct" }, { campaignGoal: "demo" }] as const) {
      startWorld();
      workspace("w");
      account("sender", "w");
      await firstMessagePrepared();
      await data.updateCampaign("w", "c", edit);
      await run(2 * HOUR);
      expect(messagesTo("ada").map((message) => message.text)).toEqual(["Written after the edit."]);
    }
  });

  test("saving an older agent's form as it opened keeps the message the owner has already read", async () => {
    // Saved before the tone and goal pickers existed. The form shows what the writer assumes.
    await firstMessagePrepared();
    await data.updateCampaign("w", "c", { messageTone: "professional", campaignGoal: "warm" });
    await run(2 * HOUR);
    expect(messagesTo("ada").map((message) => message.text)).toEqual(["Written before the edit."]);
  });

  test("an older agent keeps its voice and prepared messages when an assistant changes something else", async () => {
    agent("c", "w");
    await firstMessagePrepared();
    await saveByAssistant("c", { notifyOnReply: false });
    await run(2 * HOUR);
    expect(messagesTo("ada").map((message) => message.text)).toEqual(["Written before the edit."]);
    expect(stored("campaigns", "c")).not.toHaveProperty("messageTone");
  });

  test("an assistant that asks for a wait over 30 days is told the limit, and nothing is changed", async () => {
    agent("c", "w");
    campaign("c", "w");
    const before = [stored("agents", "c"), stored("campaigns", "c")];
    for (const wait of [{ waitValue: 31, waitUnit: "days" }, { waitValue: 721 }, { waitValue: 43_201, waitUnit: "minutes" }]) {
      const edit = saveByAssistant("c", {
        name: "New name", steps: [{ kind: "connect" }, { kind: "message", mode: "ai", ...wait }],
      });
      expect(await edit.catch((error) => error.details)).toMatchObject({
        fieldErrors: { steps: ["A wait between steps can be 30 days at most."] },
      });
    }
    expect([stored("agents", "c"), stored("campaigns", "c")]).toEqual(before);
  });

  test("an assistant can write back the sequence it read, with a wait of ten days in it", async () => {
    agent("c", "w");
    campaign("c", "w", {
      steps: AI_STEPS.map((step) => (step.id === "wait-again" ? { ...step, delayMinutes: 10 * 24 * 60 } : step)),
    });
    const steps = campaignActionsFromSteps(stored<Campaign>("campaigns", "c")!.steps);
    await saveByAssistant("c", { steps });
    expect(campaignActionsFromSteps(stored<Campaign>("campaigns", "c")!.steps)).toEqual(steps);
  });

  test("a longer wait that an agent already has is still there after its form is saved", async () => {
    workspace("w", { notificationEmail: "owner@example.com" });
    agent("c", "w", { linkedInAccountId: "sender" });
    const steps = AI_STEPS.map((step) => (step.id === "wait-again" ? { ...step, delayMinutes: 10 * 24 * 60 } : step));
    campaign("c", "w", { linkedInAccountId: "sender", steps });
    const sequence = JSON.stringify(campaignActionsFromSteps(steps));
    expect(await saveForm("c", "sender", { aiDefaultOutreach: "on", sequence })).toBeUndefined();
    expect(campaignActionsFromSteps(stored<Campaign>("campaigns", "c")!.steps)).toEqual(JSON.parse(sequence));
  });

  test("a shorter sequence is saved for everybody in the middle of it, however many they are", async () => {
    campaign("c", "w");
    const people = Array.from({ length: 520 }, (_, index) => `person${index}`);
    people.forEach((person) => messaged(person));
    const [connect, , , wait, second] = TEMPLATE_STEPS;
    await data.updateCampaign("w", "c", { steps: [connect, wait, second] });
    expect(new Set(people.map((person) => rowOf("c", person).currentStepIndex))).toEqual(new Set([2]));
  });

  test("a message that goes out while a longer sequence is saved is not sent a second time", async () => {
    campaign("c", "w");
    acceptsInvite("ada");
    lead("ada", "c", {
      status: "connected", currentStepIndex: 2, connectionSentAt: iso(-DAY),
    }, { outreachStatus: "connected" });
    // The tick sends the first message right after the save has read the row.
    hooks.afterQuery = (collection) => {
      if (collection !== "campaignEnrollments") return;
      hooks.afterQuery = undefined;
      change("campaignEnrollments", "c-ada", { status: "message_sent", currentStepIndex: 3 });
    };
    const [connect, ...rest] = TEMPLATE_STEPS;
    const intro: CampaignStep[] = [
      { id: "new-wait", type: "wait", delayMinutes: 60 },
      { id: "new-message", type: "message", messageTemplate: "Thanks for connecting." },
    ];
    await data.updateCampaign("w", "c", { steps: [connect, ...intro, ...rest] });
    await run(HOUR);
    advance(2 * DAY);
    await run(HOUR);
    expect(messagesTo("ada").map((message) => message.text)).toEqual(["Following up, ada."]);
  });
});

describe("Changing who sends", () => {
  const fromWhom = (sent: { account: string; to: string }[]) =>
    Object.fromEntries(sent.map(({ account: from, to }) => [to, from]));
  const senderOf = (person: string) => rowOf("c", person).linkedInAccountId;
  const contacted = { connectionSentAt: iso(-5 * DAY) };

  beforeEach(() => {
    account("colleague", "w");
    // Replies are read for every account with a live session, also one no campaign uses any more.
    for (const id of ["sender", "colleague"]) seed("linkedinSessions", ownAccountId(id), { status: "active" });
  });

  test("everybody who heard from the old account stays with it, and only people still waiting move to the new one", async () => {
    campaign("c", "w", { linkedInAccountId: "sender" });
    for (const person of ["followed", "accepted", "answered"]) acceptsInvite(person);
    messaged("followed");
    lead("accepted", "c", { ...contacted, status: "connected", currentStepIndex: 2 }, { outreachStatus: "connected" });
    lead("answered", "c", {
      ...contacted, status: "replied", currentStepIndex: 3, nextActionAt: iso(DAY),
    }, { outreachStatus: "replied" });
    lead("invited", "c", {
      ...contacted, status: "connection_sent", currentStepIndex: 1, nextActionAt: iso(16 * DAY),
    }, { outreachStatus: "invited" });
    lead("waiting", "c", { nextActionAt: iso(9 * DAY) });
    const before = rowOf("c", "followed").updatedAt;

    await data.updateCampaign("w", "c", { linkedInAccountId: "colleague" });
    expect(rowOf("c", "followed").updatedAt).toBe(before);
    leadWrites("answered", "One more question.");
    await run(HOUR);

    expect(fromWhom(linkedin.messages)).toEqual({
      [memberId("followed")]: ownAccountId("sender"),
      [memberId("accepted")]: ownAccountId("sender"),
      [memberId("answered")]: ownAccountId("sender"),
    });
    expect(senderOf("invited")).toBe("sender");
    expect(fromWhom(linkedin.invites)).toEqual({ [memberId("waiting")]: ownAccountId("colleague") });
  });

  test("people who waited for an account that is no longer connected are not left waiting for it", async () => {
    campaign("c", "w", { linkedInAccountId: "sender" });
    account("sender", "w", { status: "disconnected" });
    lead("ada", "c", { nextActionAt: iso(50 * MINUTE), lastError: "No connected LinkedIn account." });
    await data.updateCampaign("w", "c", { linkedInAccountId: "colleague" });
    await tick();
    expect(fromWhom(linkedin.invites)).toEqual({ [memberId("ada")]: ownAccountId("colleague") });
    expect(rowOf("c", "ada")).not.toHaveProperty("lastError");
  });

  test("people the old account could not write to, because they are connections of the new one, get their message", async () => {
    campaign("c", "w", { linkedInAccountId: "sender", steps: TEMPLATE_STEPS.slice(2) });
    acceptsInvite("ada", "colleague");
    lead("ada", "c");
    await tick();
    expect(rowOf("c", "ada").status).toBe("error");
    await data.updateCampaign("w", "c", { linkedInAccountId: "colleague" });
    await run(HOUR);
    expect(fromWhom(linkedin.messages)).toEqual({ [memberId("ada")]: ownAccountId("colleague") });
  });

  test("they keep their order and get free places among what the new account already sends, however many they are", async () => {
    campaign("c", "w", { linkedInAccountId: "sender" });
    campaign("other", "w", { linkedInAccountId: "colleague" });
    lead("grace", "other", { nextActionAt: iso(6 * MINUTE) });
    const people = Array.from({ length: 520 }, (_, index) => `person${index}`);
    // The last of the list is the next in line.
    people.forEach((person, index) => lead(person, "c", { nextActionAt: iso((600 - index) * HOUR) }));
    await data.updateCampaign("w", "c", { linkedInAccountId: "colleague" });

    const times = people.reverse().map((person) => rowOf("c", person).nextActionAt);
    expect(times).toEqual([...times].sort());
    expect(times.slice(0, 3)).toEqual([iso(), iso(12 * MINUTE), iso(18 * MINUTE)]);
    expect(new Set(people.map(senderOf))).toEqual(new Set(["colleague"]));
  });

  test("people handed to a sender who is taken off the agent go to the others, to whoever has the fewest first", async () => {
    account("third", "w");
    campaign("c", "w", { linkedInAccountId: "sender", senderAccountIds: ["sender", "colleague", "third"] });
    const invited = { ...contacted, status: "connection_sent", currentStepIndex: 1, nextActionAt: iso(16 * DAY) } as const;
    lead("one", "c", { ...invited, linkedInAccountId: "sender" });
    lead("two", "c", invited);
    lead("three", "c", { ...invited, linkedInAccountId: "colleague" });
    for (const person of ["ada", "grace", "mary"]) {
      lead(person, "c", { linkedInAccountId: "colleague", nextActionAt: iso(DAY) });
    }
    await data.updateCampaign("w", "c", { senderAccountIds: ["sender", "third"] });

    expect(["ada", "grace", "mary"].map(senderOf)).toEqual(["third", "third", "sender"]);
    expect(senderOf("three")).toBe("colleague");
  });

  test("a sender who is only disconnected for a moment keeps the people handed to them, as before", async () => {
    account("colleague", "w", { status: "disconnected" });
    campaign("c", "w", { linkedInAccountId: "sender", senderAccountIds: ["sender", "colleague"] });
    lead("ada", "c", { linkedInAccountId: "colleague", nextActionAt: iso(HOUR) });
    // With one account connected the form cannot show who else sends.
    await data.updateCampaign("w", "c", { linkedInAccountId: "sender" });
    expect(rowOf("c", "ada")).toMatchObject({ linkedInAccountId: "colleague", nextActionAt: iso(HOUR) });
    expect(stored("campaigns", "c")).toMatchObject({ senderAccountIds: ["sender", "colleague"] });
  });

  test("the new main account takes the place of the old one among several senders", async () => {
    campaign("c", "w", { linkedInAccountId: "sender", senderAccountIds: ["sender", "third"] });
    account("sender", "w", { status: "disconnected" });
    account("third", "w", { status: "disconnected" });
    lead("ada", "c", { linkedInAccountId: "sender", nextActionAt: iso(HOUR) });
    lead("grace", "c", { linkedInAccountId: "third", nextActionAt: iso(HOUR) });
    await data.updateCampaign("w", "c", { linkedInAccountId: "colleague" });
    expect(stored("campaigns", "c")).toMatchObject({ senderAccountIds: ["colleague", "third"] });
    expect(["ada", "grace"].map(senderOf)).toEqual(["colleague", "third"]);
  });

  test("an invite that is on its way when the account changes stays with the account that sent it", async () => {
    campaign("c", "w", { linkedInAccountId: "sender" });
    lead("ada", "c");
    linkedin.before = async ({ operation }) => {
      if (operation === "invite") await data.updateCampaign("w", "c", { linkedInAccountId: "colleague" });
    };
    await tick();
    expect(fromWhom(linkedin.invites)).toEqual({ [memberId("ada")]: ownAccountId("sender") });
    expect(rowOf("c", "ada")).toMatchObject({ status: "connection_sent", linkedInAccountId: "sender" });
  });

  test("somebody whose turn it is while the account changes is invited once, by the new account", async () => {
    campaign("c", "w", { linkedInAccountId: "sender" });
    lead("ada", "c");
    linkedin.before = async ({ operation }) => {
      if (operation !== "profile") return;
      linkedin.before = undefined;
      await data.updateCampaign("w", "c", { linkedInAccountId: "colleague" });
    };
    await run(20 * MINUTE);
    expect(linkedin.invites).toHaveLength(1);
    expect(fromWhom(linkedin.invites)).toEqual({ [memberId("ada")]: ownAccountId("colleague") });
  });

  test("an account that was connected again under a new entry is still the same sender, so nobody is moved", async () => {
    campaign("c", "w", { linkedInAccountId: "sender" });
    account("sender", "w", { status: "disconnected" });
    account("again", "w", { accountId: ownAccountId("sender") });
    messaged("ada");
    lead("grace", "c", { nextActionAt: iso(DAY) });
    await data.updateCampaign("w", "c", { linkedInAccountId: "again" });
    expect(["ada", "grace"].map(senderOf)).toEqual([undefined, undefined]);
    expect(rowOf("c", "grace").nextActionAt).toBe(iso(DAY));
  });

  test("after the old account was deleted, people stay with the account that wrote to them since", async () => {
    campaign("c", "w", { linkedInAccountId: "deleted" });
    account("third", "w");
    remove("linkedinAccounts", "sender");
    acceptsInvite("ada", "colleague");
    messaged("ada");
    await data.updateCampaign("w", "c", { linkedInAccountId: "third" });
    await tick();
    expect(fromWhom(linkedin.messages)).toEqual({ [memberId("ada")]: ownAccountId("colleague") });
  });

  test("people of a paused agent change their sender and stay parked", async () => {
    campaign("c", "w", { linkedInAccountId: "sender", senderAccountIds: ["sender", "colleague"] });
    const parked = { pausedDeferredAt: iso(-HOUR), nextActionAt: iso(HOUR) };
    lead("ada", "c", { ...parked, linkedInAccountId: "colleague" });
    await data.updateCampaign("w", "c", { senderAccountIds: [] });
    expect(rowOf("c", "ada")).toMatchObject({ ...parked, linkedInAccountId: "sender" });
  });

  test("the account picked on the agent's form is the one that sends, also when the old one is gone", async () => {
    workspace("w", { notificationEmail: "owner@example.com" });
    account("third", "w");
    account("sender", "w", { status: "disconnected" });
    agent("c", "w", { linkedInAccountId: "sender" });
    campaign("c", "w", { linkedInAccountId: "sender" });
    lead("ada", "c");
    expect(await saveForm("c", "colleague", { senderAccountIds: ["third"] })).toBeUndefined();
    await tick();
    expect(stored("campaigns", "c")).toMatchObject({
      linkedInAccountId: "colleague", senderAccountIds: ["colleague", "third"],
    });
    expect(fromWhom(linkedin.invites)).toEqual({ [memberId("ada")]: ownAccountId("colleague") });
  });

  test("another agent that fills the same lead group keeps its own account", async () => {
    workspace("w", { notificationEmail: "owner@example.com" });
    account("third", "w");
    agent("c", "w", { linkedInAccountId: "sender" });
    agent("other", "w", { linkedInAccountId: "colleague", targetGroupId: "group-c" });
    campaign("c", "w", { linkedInAccountId: "sender" });
    campaign("other", "w", { linkedInAccountId: "colleague", groupId: "group-c" });
    await saveForm("c", "third");
    expect(stored("campaigns", "c")).toMatchObject({ linkedInAccountId: "third" });
    expect(stored("campaigns", "other")).toMatchObject({ linkedInAccountId: "colleague" });
  });

  test("an account switched by an assistant is the one that sends too, as it is on the form", async () => {
    account("third", "w");
    agent("c", "w", { linkedInAccountId: "sender" });
    agent("other", "w", { linkedInAccountId: "third", targetGroupId: "group-c" });
    campaign("c", "w", { linkedInAccountId: "sender" });
    campaign("other", "w", { linkedInAccountId: "third", groupId: "group-c" });
    messaged("grace");
    lead("ada", "c");
    await saveByAssistant("c", { linkedInAccountId: "colleague" });
    await run(HOUR);
    expect(fromWhom(linkedin.invites)).toEqual({ [memberId("ada")]: ownAccountId("colleague") });
    expect(fromWhom(linkedin.messages)).toEqual({ [memberId("grace")]: ownAccountId("sender") });
    expect(stored("campaigns", "other")).toMatchObject({ linkedInAccountId: "third" });
  });

  test("two sequences of one agent do not land on the same places when the agent moves to another account", async () => {
    workspace("w", { settings: { dailyInviteLimit: 5 } });
    account("colleague", "w");
    agent("c", "w", { linkedInAccountId: "sender" });
    for (const id of ["c", "also"]) {
      campaign(id, "w", { groupId: "group-c", linkedInAccountId: "sender" });
      for (let index = 0; index < 20; index += 1) {
        lead(`${id}${index}x`, id, { nextActionAt: iso((1 + Math.floor(index / 5)) * DAY + index * 6 * MINUTE) });
      }
    }
    expect(await saveForm("c", "colleague")).toBeUndefined();
    const perDay = new Map<string, number>();
    for (const row of rows<CampaignEnrollment>("campaignEnrollments")) {
      const day = row.nextActionAt.slice(0, 10);
      perDay.set(day, (perDay.get(day) ?? 0) + 1);
    }
    expect(Math.max(...perDay.values())).toBe(5);
  });

  test("an assistant that sends something now reads why nothing went out", async () => {
    workspace("w", { settings: { dailyInviteLimit: 1 } });
    campaign("c", "w");
    lead("ada", "c", { nextActionAt: iso(HOUR) });
    lead("bob", "c", { nextActionAt: iso(2 * HOUR) });
    const now = (person: string) =>
      runScheduledActionNowResource({ workspace: stored<Workspace>("workspaces", "w")!, tokenId: "key" }, { enrollmentId: `c-${person}` });
    expect(await now("ada")).toMatchObject({ result: "connection", message: "Connection request sent." });
    expect((await now("bob"))?.message).toContain("limit has been reached");
  });

  test("an assistant can switch the account and name who else sends in one go", async () => {
    account("third", "w");
    account("sender", "w", { status: "disconnected" });
    agent("c", "w", { linkedInAccountId: "sender" });
    campaign("c", "w", { linkedInAccountId: "sender" });
    const saved = await saveByAssistant("c", { linkedInAccountId: "colleague", senderAccountIds: ["third"] });
    expect(saved.outreach).toMatchObject({ senderAccountIds: ["colleague", "third"] });
    expect(stored("campaigns", "c")).toMatchObject({
      linkedInAccountId: "colleague", senderAccountIds: ["colleague", "third"],
    });
  });
});

describe("AI follow-up switched off in Settings", () => {
  beforeEach(() => {
    workspace("w", { settings: { aiFollowUpEnabled: false } });
  });

  test("somebody who stays silent hears from AI once, and is still answered when they write back", async () => {
    campaign("c", "w", { steps: AI_STEPS });
    acceptsInvite("ada");
    lead("ada", "c", {
      status: "connected", currentStepIndex: 1, connectionSentAt: iso(-DAY),
    }, { outreachStatus: "connected" });
    await run(2 * HOUR);
    advance(3 * DAY);
    await run(HOUR);
    expect(messagesTo("ada")).toHaveLength(1);
    // Nor is a message paid for that nobody will get.
    expect(model.calls.filter((call) => call.kind === "message")).toHaveLength(1);
    expect(rowOf("c", "ada")).toMatchObject({
      status: "stopped", lastError: "AI follow-up is off in Settings; outreach stopped for this lead.",
    });

    leadWrites("ada", "Sorry, I was away. What is this about?");
    await run(HOUR);
    expect(messagesTo("ada")).toHaveLength(2);
  });

  test("a follow-up the owner wrote goes out, for everybody or for one person", async () => {
    campaign("c", "w");
    campaign("ai", "w", { steps: AI_STEPS });
    messaged("ada");
    for (const person of ["grace", "mary"]) messaged(person, "ai");
    change("campaignEnrollments", "ai-grace", { messageEdits: { second: "Grace, in my own words." } });
    await run(HOUR);
    expect(linkedin.messages.map((message) => message.text).sort()).toEqual([
      "Following up, ada.", "Grace, in my own words.",
    ]);
  });

  test("the list of what comes next does not promise a message that will not go out", async () => {
    campaign("c", "w", { steps: AI_STEPS });
    messaged("ada");
    lead("grace", "c", { status: "connected", currentStepIndex: 2 }, { outreachStatus: "connected" });
    const promised = await listScheduledActions("w");
    expect(promised.map((action) => [action.lead?.id, action.timeline.map((step) => step.id)])).toEqual([
      ["grace", ["connect", "first"]],
    ]);
  });
});

test("a message the owner wrote behind the third one of AI still goes out, and AI writes no fourth", async () => {
  const after = (id: string, messageTemplate = ""): CampaignStep[] => [
    { id: `wait-${id}`, type: "wait", delayMinutes: 60 },
    { id, type: "message", messageTemplate },
  ];
  campaign("c", "w", {
    steps: [
      AI_STEPS[0], ...after("one"), ...after("two"), ...after("three"),
      ...after("four", "My own last words, {{firstName}}."), ...after("five"),
    ],
  });
  acceptsInvite("ada");
  lead("ada", "c", {
    status: "connected", currentStepIndex: 1, connectionSentAt: iso(-DAY),
  }, { outreachStatus: "connected" });

  await run(DAY);

  expect(messagesTo("ada")).toHaveLength(4);
  expect(messagesTo("ada").at(-1)!.text).toBe("My own last words, ada.");
  expect(rowOf("c", "ada").status).toBe("stopped");
});

test("a save keeps the AI answering for written messages that were set up that way", async () => {
  agent("finder", "w", { targetGroupId: "group-c", targetGroupName: "c", linkedInAccountId: "sender" } as Partial<Agent>);
  campaign("c", "w", { replyHandling: "ai_until_booked", bookingLink: "https://cal.com/me/intro" });
  const messages = manualSequenceValue(seqActionsFromSteps(TEMPLATE_STEPS)!);
  const save = (reply: Record<string, string>) =>
    saveForm("finder", "sender", { manualDefaultOutreach: "on", manualSequence: messages, ...reply });
  expect(await save({ replyHandling: "ai_until_booked", bookingLink: "https://cal.com/me/intro" })).toBeUndefined();
  expect(JSON.stringify(stored<Campaign>("campaigns", "c")!.steps)).toContain("quick question");
  expect(stored<Campaign>("campaigns", "c")).toMatchObject({ replyHandling: "ai_until_booked", bookingLink: "https://cal.com/me/intro" });
  await saveByAssistant("finder", { name: "Renamed" });
  expect(stored<Campaign>("campaigns", "c")!.replyHandling).toBe("ai_until_booked");
  // A form that says nothing about it is one for written messages of old.
  expect(await save({})).toBeUndefined();
  expect(stored<Campaign>("campaigns", "c")!.replyHandling).toBe("handoff");
});
