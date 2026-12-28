// What happens when a lead answers, runs into our own message, or accepts an
// invite, with the real tick and reply check.
import { beforeEach, describe, expect, test } from "bun:test";
import {
  acceptsInvite, account, advance, campaign, change, classified, DAY, emailAnswers, emails, events, hooks, HOUR, invitePending, iso,
  lead, leadOf, leadWrites, linkedin, loadScheduler, memberId, MINUTE, model, now, ownAccountId, ownerWrites, profileUrl,
  rowOf, run, seed, startWorld, stored, tick, timedOut, workspace,
} from "./test-scheduler";
import type { LinkedInIdentity } from "../linkedin-identity";
import type { Campaign, CampaignEnrollment, CampaignStep, Conversation, Lead, ReplyIntent } from "./types";

await loadScheduler();
const { applyAcceptanceIfFirstDegree, findLeadForInboundEvent, processInboundMessage } = await import("./inbound");
const { stopLeadOutreach } = await import("./data");
const { pickLeadForProviderIdentity } = await import("../linkedin-identity");
const { USER_STOPPED_OUTREACH_ERROR } = await import("./reply-automation-policy");

const OWNER = "owner@example.com";
const wait = (id: string, delayMinutes: number): CampaignStep => ({ id, type: "wait", delayMinutes });
const message = (id: string, messageTemplate: string): CampaignStep => ({ id, type: "message", messageTemplate });
const steps = (minutesBetweenMessages: number): CampaignStep[] => [
  { id: "connect", type: "connect", includeNote: false, noteTemplate: "" },
  wait("wait-1", 10), message("first", "First message."),
  wait("wait-2", minutesBetweenMessages), message("second", "Second message."),
  wait("wait-3", minutesBetweenMessages), message("third", "Third message."),
];
const STEPS = steps(60);

// The account sent something an hour ago. One that has not sent for two weeks
// has its chats read once an hour only.
function newWorld() {
  startWorld();
  workspace("w", { notificationEmail: OWNER });
  account("sender", "w");
  seed("actionSpacing", "sender", { lastSentAt: now() - HOUR });
}
beforeEach(newWorld);

const conversationOf = (leadId: string, workspaceId = "w") =>
  stored<Conversation>("conversations", `${workspaceId}-${leadId}`);
const sentTexts = () => linkedin.messages.map(({ text }) => text);
const profileViews = () => linkedin.calls.filter(({ operation }) => operation === "profile").length;
const mailKinds = () => emails.map(({ kind }) => kind);

// A lead our campaign wrote to a day ago, and who is a connection by now. The
// next message is two days away unless the row says otherwise.
function messagedLead(
  id = "ada", campaignId = "c", row: Partial<CampaignEnrollment> = {}, extra: Partial<Lead> = {},
) {
  const { workspaceId } = stored<Campaign>("campaigns", campaignId)!;
  lead(id, campaignId, {
    status: "message_sent", currentStepIndex: 4, connectionSentAt: iso(-3 * DAY), nextActionAt: iso(2 * DAY), ...row,
  }, { outreachStatus: "messaged", ...extra });
  acceptsInvite(id);
  const sentAt = now() - 25 * HOUR;
  const messageId = ownerWrites(id, "First message.", "sender", sentAt);
  seed("conversations", `${workspaceId}-${id}`, {
    id: `${workspaceId}-${id}`, workspaceId, leadId: id, campaignId, userId: workspaceId, status: "open",
    messages: [{
      id: messageId, direction: "outbound", outboundSource: "automation", senderName: "You",
      body: "First message.", createdAt: new Date(sentAt).toISOString(),
    }],
    createdAt: iso(-25 * HOUR), updatedAt: iso(-25 * HOUR),
  });
}

// What each reply means to the model, by its text.
function reads(intents: Record<string, ReplyIntent>, ownerRequest = "") {
  model.classify = async (input) => {
    const { latestInbound } = input as { latestInbound: string };
    return classified({ intent: intents[latestInbound] ?? "neutral", ownerRequest })();
  };
}
const inbound = (leadId: string, body: string, providerMessageId: string, workspaceId = "w") => ({
  workspaceId, lead: leadOf(leadId), body, senderName: leadId, providerMessageId, providerCreatedAt: iso(),
});

// The note is in LinkedIn's thread, not among the messages we store.
test("an answer to the invite note is read and answered with the note in view", async () => {
  const note = "Hi, want a one page checklist for month end?";
  campaign("c", "w", { steps: STEPS, replyHandling: "ai" });
  lead("ada", "c", {
    status: "connection_sent", currentStepIndex: 1, connectionSentAt: iso(-HOUR), connectionNote: note,
  }, { outreachStatus: "invited" });
  acceptsInvite("ada");
  reads({ "Yes please": "warm" });
  leadWrites("ada", "Yes please");
  await run(HOUR);
  for (const kind of ["classify", "reply"]) {
    const { conversation } = model.calls.find((call) => call.kind === kind)!.input as {
      conversation: Conversation["messages"];
    };
    expect(conversation[0]).toMatchObject({ direction: "outbound", body: note });
  }
});

describe("a conversation that is over", () => {
  test("a lead whose sequence ended without an answer does not get it again when our last message is read back", async () => {
    campaign("c", "w", { steps: STEPS.slice(0, 5) });
    messagedLead("ada", "c", { nextActionAt: iso() });
    await run(5 * HOUR);
    expect(sentTexts()).toEqual(["Second message."]);
    const viewsAtTheEnd = profileViews();
    await run(3 * HOUR);
    expect(sentTexts()).toEqual(["Second message."]);
    expect(rowOf("c", "ada").status).toBe("stopped");
    expect(leadOf("ada").outreachStatus).toBe("messaged");
    expect(viewsAtTheEnd).toBe(0);
    expect(profileViews()).toBe(0);
  });

  test("a no that crosses with our next message is the end, not a new start", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada", "c", { nextActionAt: iso() });
    reads({ "Not interested, thanks": "negative" });
    linkedin.before = ({ operation, text }) => {
      if (operation === "message" && text === "Second message.") leadWrites("ada", "Not interested, thanks", "sender", now() - 1000);
    };
    await run(6 * HOUR);
    expect(sentTexts()).toEqual(["Second message."]);
    expect(rowOf("c", "ada").status).toBe("stopped");
    expect(leadOf("ada").outreachStatus).toBe("replied");
    expect(profileViews()).toBe(0);
  });

  test("an acceptance only our own invite note shows still starts the sequence, with one look at the profile", async () => {
    campaign("c", "w", { steps: STEPS });
    lead("ada", "c", {
      status: "connection_sent", currentStepIndex: 1, connectionSentAt: iso(-HOUR), connectionNote: "Hi Ada",
      nextActionAt: iso(20 * DAY),
    }, { outreachStatus: "invited" });
    acceptsInvite("ada");
    expect(await applyAcceptanceIfFirstDegree({
      workspaceId: "w", lead: leadOf("ada"), account: stored("linkedinAccounts", "sender"),
    })).toBe(true);
    expect(rowOf("c", "ada").status).toBe("connected");
    expect(leadOf("ada").outreachStatus).toBe("connected");
    expect(profileViews()).toBe(1);
  });

  test("an invite we gave up on can still be accepted later", async () => {
    campaign("c", "w", { steps: STEPS });
    lead("ada", "c", {
      status: "stopped", inviteExpired: true, currentStepIndex: 1, connectionSentAt: iso(-22 * DAY),
    }, { outreachStatus: "invited" });
    acceptsInvite("ada");
    expect(await applyAcceptanceIfFirstDegree({
      workspaceId: "w", lead: leadOf("ada"), account: stored("linkedinAccounts", "sender"),
    })).toBe(true);
    expect(rowOf("c", "ada").status).toBe("connected");
  });

  test("an invite from one of the owner's LinkedIn accounts is not accepted by a chat on another", async () => {
    account("second", "w");
    seed("actionSpacing", "second", { lastSentAt: now() - HOUR });
    campaign("c", "w", { steps: STEPS, groupId: "g", linkedInAccountId: "sender" });
    campaign("other", "w", { steps: STEPS, groupId: "g", linkedInAccountId: "second" });
    lead("ada", "c", { status: "connection_sent", currentStepIndex: 1, connectionSentAt: iso(-DAY), nextActionAt: iso(20 * DAY) });
    lead("ada", "other", { status: "connected", currentStepIndex: 2, connectionSentAt: iso(-DAY) }, { outreachStatus: "connected" });
    invitePending("ada");
    acceptsInvite("ada", "second");
    await run(HOUR);
    expect(linkedin.messages.map((sent) => [sent.account, sent.text])).toEqual([[ownAccountId("second"), "First message."]]);
    expect(rowOf("c", "ada").status).toBe("connection_sent");
  });

  test("the lead as it is now decides, not the copy the reply check loaded before they answered", async () => {
    campaign("c", "w", { steps: STEPS });
    lead("ada", "c", { status: "connection_sent", currentStepIndex: 1, connectionSentAt: iso(-HOUR) }, { outreachStatus: "invited" });
    acceptsInvite("ada");
    const loadedEarlier = leadOf("ada");
    reads({ "No thanks": "negative" });
    await processInboundMessage(inbound("ada", "No thanks", "in-1"));
    expect(await applyAcceptanceIfFirstDegree({
      workspaceId: "w", lead: loadedEarlier, account: stored("linkedinAccounts", "sender"),
    })).toBe(false);
    expect(rowOf("c", "ada").status).toBe("stopped");
    expect(profileViews()).toBe(0);
  });
});

describe("a reply that arrives while something else happens to the lead", () => {
  test("a lead who answers while the result of our message is lost gets one answer, and the message is not repeated", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada", "c", { nextActionAt: iso() });
    linkedin.after = async ({ operation, text }) => {
      if (operation !== "message" || text !== "Second message.") return;
      linkedin.after = undefined;
      advance(1000);
      await processInboundMessage(inbound("ada", "What does it cost?", leadWrites("ada", "What does it cost?")));
      throw timedOut();
    };
    await run(2 * HOUR);
    expect(sentTexts()).toEqual(["Second message.", "Thanks for getting back to me."]);
    expect(conversationOf("ada")!.messages.map(({ body, outboundSource }) => [body, outboundSource])).toEqual([
      ["First message.", "automation"], ["Second message.", "automation"],
      ["What does it cost?", undefined], ["Thanks for getting back to me.", "automation"],
    ]);
    expect(rowOf("c", "ada")).toMatchObject({ status: "replied" });
    expect(rowOf("c", "ada").pendingAction).toBeUndefined();
  });

  test("an out-of-office answer while the result of our message is lost does not make it look like the owner's own", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada", "c", { nextActionAt: iso() });
    reads({ "I am away until Monday": "ooo" });
    linkedin.after = ({ operation }) => {
      if (operation !== "message") return;
      linkedin.after = undefined;
      throw timedOut();
    };
    await run(4 * MINUTE);
    leadWrites("ada", "I am away until Monday");
    await run(HOUR);
    leadWrites("ada", "I am back, what does it cost?");
    await run(3 * HOUR);
    expect(sentTexts()).toHaveLength(2);
    expect(conversationOf("ada")!.messages.map(({ body }) => body)).toContain("Second message.");
    expect(emails).toEqual([]);
  });

  test("a lead who answers right before our next message goes out gets the answer instead of it", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada", "c", { nextActionAt: iso() });
    linkedin.after = async ({ operation }) => {
      if (operation !== "history") return;
      linkedin.after = undefined;
      await processInboundMessage(inbound("ada", "What does it cost?", leadWrites("ada", "What does it cost?")));
    };
    await run(HOUR);
    expect(sentTexts()).toEqual(["Thanks for getting back to me."]);
    expect(rowOf("c", "ada").status).toBe("replied");
  });

  test("a Stop pressed while the answer is being stored keeps the AI quiet and tells the owner", async () => {
    campaign("c", "w", { steps: STEPS, groupId: "g" });
    campaign("other", "w", { steps: STEPS, groupId: "g" });
    messagedLead("ada", "c");
    lead("ada", "other", { status: "connected", currentStepIndex: 1 });
    hooks.beforeWrite = (path) => {
      if (path !== "conversations/w-ada") return;
      hooks.beforeWrite = undefined;
      for (const id of ["c-ada", "other-ada"]) {
        change("campaignEnrollments", id, { status: "stopped", lastError: USER_STOPPED_OUTREACH_ERROR });
      }
    };
    leadWrites("ada", "What does it cost?");
    await run(HOUR);
    expect(linkedin.messages).toEqual([]);
    for (const id of ["c", "other"]) {
      expect(rowOf(id, "ada")).toMatchObject({ status: "stopped", lastError: USER_STOPPED_OUTREACH_ERROR });
    }
    expect(mailKinds()).toContain("reply");
  });

  test("a Stop pressed while the model reads the answer is not replaced by a weaker one", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada");
    model.classify = async () => {
      await stopLeadOutreach("w", "ada");
      return classified({ intent: "ooo" })();
    };
    await processInboundMessage(inbound("ada", "I am away until Monday", "in-1"));
    expect(rowOf("c", "ada")).toMatchObject({ status: "stopped", lastError: USER_STOPPED_OUTREACH_ERROR });
    model.classify = classified({ intent: "question" });
    await processInboundMessage(inbound("ada", "I am back, what is this about?", "in-2"));
    await run(HOUR);
    expect(linkedin.messages).toEqual([]);
  });

  // The check breaks off at every write it makes, in turn. The next one reads
  // the same message again and has to end where an undisturbed check ends.
  async function breakOffAtEveryWrite(answeredBefore: boolean) {
    const outcomes: Array<[ReplyIntent, Campaign["replyHandling"], { status: CampaignEnrollment["status"]; answers: number; mails: string[] }]> = [
      ["question", "ai", { status: "replied", answers: 1, mails: [] }],
      ["negative", "ai", { status: "stopped", answers: 0, mails: [] }],
      ["hot", "ai", { status: "stopped", answers: 0, mails: ["interested"] }],
      ["hot", "handoff", { status: "replied", answers: 0, mails: ["reply"] }],
    ];
    for (const [intent, replyHandling, outcome] of outcomes) {
      for (let failing = 0, reached = true; reached; failing += 1) {
        newWorld();
        campaign("c", "w", { steps: steps(3 * 24 * 60), replyHandling });
        messagedLead("ada");
        reads({ "Who are you?": "question", "Here is my answer": intent });
        if (answeredBefore) {
          leadWrites("ada", "Who are you?");
          await run(HOUR);
          linkedin.messages.length = emails.length = 0;
        }
        const reply = inbound("ada", "Here is my answer", leadWrites("ada", "Here is my answer"));
        let write = 0;
        reached = false;
        hooks.beforeWrite = () => {
          if (write++ !== failing) return;
          reached = true;
          throw new Error("The check broke off.");
        };
        await processInboundMessage(reply).catch(() => undefined);
        hooks.beforeWrite = undefined;
        await run(2 * HOUR);
        const mails = new Set(emails.map(({ kind, input }) => `${kind} ${input.idempotencyKey}`));
        expect({
          intent, replyHandling, failing,
          status: rowOf("c", "ada").status,
          answers: linkedin.messages.length,
          mails: [...mails].map((mail) => mail.split(" ")[0]),
          stored: conversationOf("ada")!.messages.filter(({ body }) => body === "Here is my answer").length,
          lead: leadOf("ada").outreachStatus,
        }).toEqual({ intent, replyHandling, failing, ...outcome, stored: 1, lead: "replied" });
      }
    }
  }

  test("a first reply is still neither lost nor handled twice when the check breaks off half way", () =>
    breakOffAtEveryWrite(false));

  test("a later reply is neither lost nor taken for the one before it when the check breaks off half way", () =>
    breakOffAtEveryWrite(true));

  test("a reply is still answered when the check broke off and our next message went out before it came round", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada", "c", { nextActionAt: iso() });
    hooks.beforeWrite = (path) => {
      if (path !== "campaignEnrollments/c-ada") return;
      hooks.beforeWrite = undefined;
      throw new Error("The check broke off.");
    };
    const reply = inbound("ada", "What does it cost?", leadWrites("ada", "What does it cost?"));
    await expect(processInboundMessage(reply)).rejects.toThrow("The check broke off.");
    await run(3 * HOUR);
    expect(sentTexts()).toEqual(["Second message.", "Thanks for getting back to me."]);
    expect(rowOf("c", "ada").status).toBe("replied");
  });

  test("a Stop pressed at any point of handling a reply holds", async () => {
    for (let pressed = 0, reached = true; reached; pressed += 1) {
      newWorld();
      campaign("c", "w", { steps: STEPS });
      messagedLead("ada");
      let write = 0;
      reached = false;
      hooks.beforeWrite = (path) => {
        // The row itself cannot change under its own write: Firestore starts over.
        if (path.startsWith("campaignEnrollments/") || write++ !== pressed) return;
        reached = true;
        change("campaignEnrollments", "c-ada", { status: "stopped", lastError: USER_STOPPED_OUTREACH_ERROR });
      };
      await processInboundMessage(inbound("ada", "What does it cost?", leadWrites("ada", "What does it cost?")));
      hooks.beforeWrite = undefined;
      await run(HOUR);
      if (!reached) break;
      expect({ pressed, sent: sentTexts(), status: rowOf("c", "ada").status, reason: rowOf("c", "ada").lastError })
        .toEqual({ pressed, sent: [], status: "stopped", reason: USER_STOPPED_OUTREACH_ERROR });
    }
  });

  test("a lead who answers the invite note before accepting still gets an answer", async () => {
    campaign("c", "w", { steps: STEPS });
    lead("ada", "c", {
      status: "connection_sent", currentStepIndex: 1, connectionSentAt: iso(-HOUR), connectionNote: "Hi Ada",
      nextActionAt: iso(20 * DAY),
    }, { outreachStatus: "invited" });
    leadWrites("ada", "What is this about?");
    await run(HOUR);
    expect(sentTexts()).toEqual(["Thanks for getting back to me."]);
    expect(rowOf("c", "ada").status).toBe("replied");
    expect(events.filter(({ kind }) => kind === "accepted")).toHaveLength(1);
  });
});

describe("a lead who answers while nobody knows yet whether their invite arrived", () => {
  const NO = "Not interested, thanks", BYE = "All the best then", ASKS = "What does it cost?";
  test.each<[string, Campaign["replyHandling"], string[], { answers: number; mails: string[]; status: CampaignEnrollment["status"] }]>([
    ["a question is answered once", "ai_until_booked", [ASKS], { answers: 1, mails: [], status: "replied" }],
    ["a no is the end", "ai_until_booked", [NO], { answers: 0, mails: [], status: "stopped" }],
    ["a no stays the end when they write once more", "ai_until_booked", [NO, BYE], { answers: 0, mails: ["reply"], status: "stopped" }],
    ["a hand-off campaign leaves the answer to the owner", "handoff", [ASKS], { answers: 0, mails: ["reply"], status: "replied" }],
  ])("%s", async (_, replyHandling, texts, expected) => {
    campaign("c", "w", { steps: STEPS, replyHandling });
    lead("ada", "c");
    reads({ [NO]: "negative", [BYE]: "neutral", [ASKS]: "question" });
    linkedin.after = ({ operation }) => {
      if (operation !== "invite") return;
      linkedin.after = undefined;
      throw timedOut();
    };
    await tick();
    expect(rowOf("c", "ada")).toMatchObject({ status: "queued", pendingAction: { kind: "connection" } });
    acceptsInvite("ada");
    for (const text of texts) {
      leadWrites("ada", text);
      await run(6 * MINUTE);
    }
    await run(3 * HOUR);
    // A message read twice is mailed under the same key, and goes out once.
    const mails = new Map(emails.map(({ kind, input }) => [input.idempotencyKey, kind] as const));
    expect({ answers: linkedin.messages.length, mails: [...mails.values()], status: rowOf("c", "ada").status }).toEqual(expected);
    // The invite did arrive and was accepted, and both count.
    expect(linkedin.invites).toHaveLength(1);
    expect(events.filter(({ kind }) => kind === "accepted")).toHaveLength(1);
    expect(rowOf("c", "ada").connectionSentAt).toBe(iso(-3 * HOUR - texts.length * 6 * MINUTE));
  });
});

describe("one reply, one answer", () => {
  const answers = () => sentTexts().length;

  test("a lead another campaign once skipped as a duplicate gets one answer, not two", async () => {
    campaign("c", "w", { steps: STEPS, groupId: "g" });
    campaign("a-later-one", "w", { steps: STEPS, groupId: "g" });
    messagedLead("ada", "c");
    lead("ada", "a-later-one", { status: "stopped" });
    leadWrites("ada", "What does it do?");
    await run(3 * HOUR);
    expect(answers()).toBe(1);
    expect(rowOf("c", "ada").status).toBe("replied");
    expect(rowOf("a-later-one", "ada").status).toBe("stopped");
  });

  test("the campaign the conversation belongs to answers, and the other one ends", async () => {
    campaign("c", "w", { steps: STEPS, groupId: "g" });
    campaign("other", "w", { steps: STEPS, groupId: "g" });
    messagedLead("ada", "c");
    lead("ada", "other", {
      status: "message_sent", currentStepIndex: 5, connectionSentAt: iso(-DAY), nextActionAt: iso(HOUR), updatedAt: iso(MINUTE),
    });
    await processInboundMessage(inbound("ada", "What does it do?", "in-1"));
    expect([rowOf("c", "ada").status, rowOf("other", "ada").status]).toEqual(["reply_received", "replied"]);
    await run(3 * HOUR);
    expect(answers()).toBe(1);
  });

  test("without a conversation yet, the campaign that got furthest with the lead answers", async () => {
    for (const id of ["a", "b", "c"]) campaign(id, "w", { steps: STEPS, groupId: "g" });
    lead("ada", "a", { status: "connection_sent", currentStepIndex: 1, connectionSentAt: iso(-DAY) }, { outreachStatus: "messaged" });
    lead("ada", "b", { status: "stopped", currentStepIndex: 7, connectionSentAt: iso(-9 * DAY) });
    lead("ada", "c", { status: "connected", currentStepIndex: 2, connectionSentAt: iso(-DAY) });
    await processInboundMessage(inbound("ada", "What does it do?", "in-1"));
    expect(["a", "b", "c"].map((id) => rowOf(id, "ada").status)).toEqual(["replied", "reply_received", "replied"]);
    expect(conversationOf("ada")!.campaignId).toBe("b");
  });

  test("of two campaigns that got equally far, the one that wrote last answers", async () => {
    for (const id of ["a", "b"]) {
      campaign(id, "w", { steps: STEPS, groupId: "g" });
      lead("ada", id, { status: "message_sent", currentStepIndex: 3, updatedAt: iso(id === "b" ? -HOUR : -DAY) }, { outreachStatus: "messaged" });
    }
    await processInboundMessage(inbound("ada", "What does it do?", "in-1"));
    expect(["a", "b"].map((id) => rowOf(id, "ada").status)).toEqual(["replied", "reply_received"]);
  });

  test("the campaign whose last message got lost answers, or that message would pass for the owner's own and end it all", async () => {
    campaign("c", "w", { steps: STEPS, groupId: "g" });
    campaign("other", "w", { steps: STEPS, groupId: "g" });
    messagedLead("ada", "c", { nextActionAt: iso(DAY) });
    lead("ada", "other", { status: "message_sent", currentStepIndex: 4, connectionSentAt: iso(-DAY) }, { outreachStatus: "messaged" });
    linkedin.after = ({ operation }) => {
      if (operation !== "message") return;
      linkedin.after = undefined;
      throw timedOut();
    };
    await tick();
    advance(MINUTE);
    leadWrites("ada", "What does it cost?");
    await run(HOUR);
    expect(sentTexts()).toEqual(["Second message.", "Thanks for getting back to me."]);
    expect(leadOf("ada").outreachStatus).toBe("replied");
  });

  test("a lead two of the owner's LinkedIn accounts wrote to is answered from the one they answered", async () => {
    account("second", "w");
    seed("actionSpacing", "second", { lastSentAt: now() - HOUR });
    const slow = { steps: steps(3 * 24 * 60), groupId: "g" };
    campaign("c", "w", { ...slow, linkedInAccountId: "sender" });
    campaign("other", "w", { ...slow, linkedInAccountId: "second" });
    messagedLead("ada", "c");
    lead("ada", "other", { status: "connection_sent", currentStepIndex: 1, connectionSentAt: iso(-DAY), nextActionAt: iso(20 * DAY) });
    acceptsInvite("ada", "second");
    leadWrites("ada", "What does it do?", "second");
    await run(HOUR);
    expect(linkedin.messages.map((sent) => sent.account)).toEqual([ownAccountId("second")]);
  });

  test("what a lead writes to another of the owner's LinkedIn accounts is not answered from the campaign's; the owner hears of it", async () => {
    account("second", "w");
    seed("actionSpacing", "second", { lastSentAt: now() - HOUR });
    seed("linkedinSessions", ownAccountId("second"), { status: "active" });
    campaign("c", "w", { steps: STEPS.slice(0, 5), linkedInAccountId: "sender" });
    messagedLead("ada", "c", { status: "stopped", currentStepIndex: 5 });
    acceptsInvite("ada", "second");
    leadWrites("ada", "Dinner on Friday?", "second");
    await run(3 * HOUR);
    expect(sentTexts()).toEqual([]);
    expect(new Set(mailKinds())).toEqual(new Set(["reply"]));
  });

  for (const [what, intent] of [["a no", "negative"], ["a booked meeting", "meeting_booked"]] as const) {
    test(`${what} written to another of the owner's LinkedIn accounts ends the AI on the campaign's account too`, async () => {
      account("second", "w");
      seed("actionSpacing", "second", { lastSentAt: now() - HOUR });
      seed("linkedinSessions", ownAccountId("second"), { status: "active" });
      campaign("c", "w", { steps: STEPS.slice(0, 5), linkedInAccountId: "sender" });
      messagedLead("ada", "c", { status: "stopped", currentStepIndex: 5 });
      acceptsInvite("ada", "second");
      model.classify = classified({ intent, confidence: 0.95 });
      leadWrites("ada", "That is settled", "second");
      await run(HOUR);
      expect(emails).not.toEqual([]);
      model.classify = classified({ intent: "neutral" });
      leadWrites("ada", "Nice weather");
      await run(3 * HOUR);
      expect(sentTexts()).toEqual([]);
    });
  }

  test("a reply that two campaigns lost their answer to before the update gets one answer", async () => {
    for (const status of ["error", "connected"] as const) {
      newWorld();
      for (const id of ["c", "d"]) campaign(id, "w", { steps: STEPS, groupId: "g" });
      const old = { status, currentStepIndex: 3, nextActionAt: iso(-HOUR) };
      messagedLead("ada", "c", old);
      lead("ada", "d", { ...old, connectionSentAt: iso(-3 * DAY) });
      // Longer ago than the reply check looks back.
      const wroteAt = -(24 * HOUR + 30 * MINUTE);
      const id = leadWrites("ada", "What does it cost?", "sender", now() + wroteAt);
      const { messages } = conversationOf("ada")!;
      change("leads", "ada", { outreachStatus: "replied" });
      change("conversations", "w-ada", {
        messages: [...messages, { id, direction: "inbound", senderName: "ada", body: "What does it cost?", createdAt: iso(wroteAt) }],
        replyIntent: "question", replyIntentConfidence: 0.9, replyIntentMessageId: id,
      });
      await run(DAY);
      expect([status, sentTexts().length]).toEqual([status, 1]);
    }
  });

  test("a label from before the update says nothing about what the lead writes while the model is down", async () => {
    for (const [says, intent, mails] of [["No, please stop", "negative", []], ["Yes, can we talk?", "hot", ["interested"]]] as const) {
      newWorld();
      campaign("c", "w", { steps: STEPS });
      messagedLead("ada");
      model.classify = classified({ intent: "question" });
      leadWrites("ada", "What does it do?");
      await run(HOUR);
      // Labels did not say which message they were about.
      change("conversations", "w-ada", { replyIntentMessageId: undefined });
      emails.length = 0;
      const back = now() + 5 * HOUR;
      model.classify = async () =>
        now() < back ? classified({ intent: "neutral", confidence: 0.4, failed: true })() : classified({ intent })();
      model.reply = async () => {
        if (now() < back) throw new Error("overloaded");
        return "It costs 10 dollars.";
      };
      leadWrites("ada", says);
      await run(DAY);
      expect([says, sentTexts().length, mailKinds()]).toEqual([says, 1, [...mails]]);
    }
  });

  test("an out-of-office answer does not hide an earlier no", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada");
    for (const intent of ["negative", "ooo", "neutral"] as const) {
      model.classify = classified({ intent, confidence: 0.95 });
      leadWrites("ada", `This one is ${intent}`);
      await run(HOUR);
    }
    expect(sentTexts()).toEqual([]);
  });

  test("the account that took over from a removed one still answers", async () => {
    campaign("c", "w", { steps: STEPS, linkedInAccountId: "removed" });
    messagedLead("ada");
    leadWrites("ada", "What does it cost?");
    await run(3 * HOUR);
    expect(sentTexts()).toHaveLength(1);
    expect(emails).toEqual([]);
  });

  test("a campaign that never wrote to the person does not start answering them; the owner hears of it", async () => {
    campaign("c", "w", { steps: STEPS });
    lead("ada", "c", { status: "stopped" }, { outreachStatus: "connected" });
    leadWrites("ada", "Hi, are you around?");
    await run(HOUR);
    expect(linkedin.messages).toEqual([]);
    expect(conversationOf("ada")!.messages).toHaveLength(1);
    expect(mailKinds()).toContain("reply");
  });

  test("the owner still answers when a hand-off campaign wrote to the lead and an AI one only skipped them", async () => {
    campaign("ai", "w", { steps: STEPS, groupId: "g" });
    campaign("hand", "w", { steps: STEPS, groupId: "g", replyHandling: "handoff" });
    messagedLead("ada", "hand");
    lead("ada", "ai", { status: "stopped" });
    leadWrites("ada", "What does it do?");
    await run(HOUR);
    expect(linkedin.messages).toEqual([]);
    expect(emails[0]).toMatchObject({ kind: "reply", input: { handoff: true, campaignName: "hand" } });
  });

  test("a lead both an AI and a hand-off campaign wrote to is still answered by the AI, with a mail to the owner", async () => {
    campaign("ai", "w", { steps: STEPS, groupId: "g" });
    campaign("hand", "w", { steps: STEPS, groupId: "g", replyHandling: "handoff" });
    messagedLead("ada", "hand");
    lead("ada", "ai", { status: "message_sent", currentStepIndex: 3, connectionSentAt: iso(-DAY), nextActionAt: iso(DAY) });
    leadWrites("ada", "What does it do?");
    await run(HOUR);
    expect(answers()).toBe(1);
    expect([rowOf("ai", "ada").status, rowOf("hand", "ada").status]).toEqual(["replied", "replied"]);
    expect(emails[0]).toMatchObject({ kind: "reply", input: { handoff: true } });
  });
});

describe("an answer that cannot be written for a while", () => {
  // The model is down for so many minutes. Returns when the lead got answers, in
  // minutes after they first wrote.
  async function answeredAfter(outage: number, duration: number, meanwhile?: () => Promise<unknown>) {
    const asked = now();
    const { reply } = model;
    model.reply = async (input) => {
      if (now() < asked + outage * MINUTE) throw new Error("overloaded");
      return reply(input);
    };
    leadWrites("ada", "What does it cost?");
    await meanwhile?.();
    await run(asked + duration - now());
    return linkedin.messages.map(({ at }) => (at - asked) / MINUTE);
  }

  test("a lead waits for the answer about as long as the outage lasts, not most of a day", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada");
    const [answered, ...more] = await answeredAfter(90, DAY);
    expect(answered).toBeLessThan(2 * 60);
    expect(more).toEqual([]);
  });

  test("one that never works is tried less and less, so others get their turn", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada");
    let tries = 0;
    model.reply = async () => {
      tries += 1;
      throw new Error("overloaded");
    };
    leadWrites("ada", "What does it cost?");
    await run(2 * DAY);
    expect(tries).toBeGreaterThan(5);
    expect(tries).toBeLessThan(15);
  });

  test("messages that failed before the lead wrote do not make them wait longer", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada", "c", { retryCount: 5, nextActionAt: iso(6 * HOUR) });
    const [answered] = await answeredAfter(20, DAY);
    expect(answered).toBeLessThan(60);
  });

  test("a lead who asks again after the outage is answered soon, once", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada");
    const answered = await answeredAfter(4 * 60, DAY, async () => {
      await run(4 * HOUR + 10 * MINUTE);
      leadWrites("ada", "Hello?");
    });
    expect(answered).toHaveLength(1);
    expect(answered[0]).toBeLessThan(4 * 60 + 40);
  });
});

describe("a lead who was refused or handed over", () => {
  const INTENTS: ReplyIntent[] = ["hot", "meeting_booked", "warm", "question", "neutral", "not_now", "negative", "ooo"];
  const over: Record<string, ReplyIntent[]> = {
    ai: ["hot", "meeting_booked", "not_now", "negative"],
    ai_until_interest: ["hot", "meeting_booked", "not_now", "negative"],
    ai_until_booked: ["meeting_booked", "not_now", "negative"],
    handoff: INTENTS,
  };

  for (const [replyHandling, ended] of Object.entries(over)) {
    test(`${replyHandling === "handoff" ? "still " : ""}does not get the AI back with their next messages (${replyHandling})`, async () => {
      for (const intent of INTENTS) {
        newWorld();
        campaign("c", "w", { steps: STEPS, replyHandling: replyHandling as Campaign["replyHandling"] });
        messagedLead("ada");
        reads({ "The first answer": intent, "All the best then": "neutral", "What does it cost?": "question" });
        leadWrites("ada", "The first answer");
        await run(40 * MINUTE);
        const mailed = emails.length;
        for (const text of ["All the best then", "What does it cost?"]) {
          linkedin.messages.length = 0;
          leadWrites("ada", text);
          await run(40 * MINUTE);
          expect({ intent, text, answers: linkedin.messages.length })
            .toEqual({ intent, text, answers: ended.includes(intent) ? 0 : 1 });
        }
        // Nobody else answers now, so the owner has to know about each of them.
        if (ended.includes(intent)) {
          const told = emails.slice(mailed).map(({ input }) => input.body);
          expect({ intent, told: new Set(told) }).toEqual({ intent, told: new Set(["All the best then", "What does it cost?"]) });
        } else expect({ intent, mails: emails.length }).toEqual({ intent, mails: mailed });
      }
    });
  }

  test("the no itself is still not mailed to the owner when the reply check reads it again", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada");
    reads({ "Not interested, thanks": "negative" });
    leadWrites("ada", "Not interested, thanks");
    await run(HOUR);
    expect(rowOf("c", "ada")).toMatchObject({ status: "stopped", lastError: "Skipped AI reply (intent: negative)." });
    expect(emails).toEqual([]);
  });

  test("or because they accept an old invite after all", async () => {
    campaign("c", "w", { steps: STEPS });
    lead("ada", "c", {
      status: "stopped", inviteExpired: true, currentStepIndex: 1, connectionSentAt: iso(-30 * DAY),
    }, { outreachStatus: "invited" });
    invitePending("ada");
    reads({ "No thanks": "negative" });
    leadWrites("ada", "No thanks");
    await run(HOUR);
    leadWrites("ada", "All the best to you");
    await run(HOUR);
    acceptsInvite("ada");
    await run(6 * HOUR);
    expect(sentTexts()).toEqual([]);
    expect(rowOf("c", "ada").status).toBe("stopped");
  });

  test("a second campaign does not take over a lead who said no to the first", async () => {
    campaign("c", "w", { steps: STEPS, groupId: "g" });
    campaign("other", "w", { steps: STEPS, groupId: "g" });
    messagedLead("ada", "c");
    lead("ada", "other", { status: "message_sent", currentStepIndex: 3, connectionSentAt: iso(-DAY), nextActionAt: iso(DAY) });
    reads({ "Not interested, thanks": "negative", "What does it cost?": "question" });
    for (const text of ["Not interested, thanks", "All the best then", "What does it cost?"]) {
      leadWrites("ada", text);
      await run(40 * MINUTE);
    }
    expect(linkedin.messages).toEqual([]);
  });

  test("a lead who shows interest again is mailed about too, although the interest mail itself goes out once", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada");
    reads({ "Yes, can we talk?": "hot", "I am free on Tuesday": "hot", "Tuesday at three then": "meeting_booked" });
    for (const text of ["Yes, can we talk?", "I am free on Tuesday", "Tuesday at three then"]) {
      leadWrites("ada", text);
      await run(DAY);
    }
    expect(linkedin.messages).toEqual([]);
    // A message read twice is mailed under the same key, and goes out once.
    const mails = new Map(emails.map(({ kind, input }) => [input.idempotencyKey, [kind, input.interestSignal ?? input.body]]));
    expect([...mails.values()]).toEqual([
      ["interested", "Yes, can we talk?"], ["reply", "I am free on Tuesday"], ["interested", "Tuesday at three then"],
    ]);
  });

  describe("and refuses once more", () => {
    async function refused() {
      campaign("c", "w", { steps: STEPS });
      messagedLead("ada");
      model.classify = async (input) => {
        const { latestInbound } = input as { latestInbound: string };
        return classified({ intent: "not_now", ownerRequest: latestInbound.includes("PDF") ? "a PDF" : "" })();
      };
      leadWrites("ada", "Not this quarter");
      await run(HOUR);
      expect(emails).toEqual([]);
    }

    test("the owner gets one mail about it, however often the reply check reads it", async () => {
      await refused();
      leadWrites("ada", "Still not, but do send me the PDF");
      await run(HOUR);
      // The mail service drops one it already has, by its key.
      const mails = new Map(emails.map(({ kind, input }) => [input.idempotencyKey, [kind, input.body]] as const));
      expect([...mails.values()]).toEqual([["reply", "Still not, but do send me the PDF"]]);
    });

    test("a mail about it that failed goes out with the next check", async () => {
      await refused();
      hooks.beforeWrite = (path) => {
        if (path !== "notificationLocks/w-ada-reply") return;
        hooks.beforeWrite = undefined;
        throw new Error("14 UNAVAILABLE");
      };
      leadWrites("ada", "Still not the right time");
      await run(HOUR);
      expect(emails.map(({ kind, input }) => [kind, input.body])).toEqual([["reply", "Still not the right time"]]);
    });
  });

  test("the mail about a lead who shows interest again goes out with the next check when it failed", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada");
    reads({ "Yes, can we talk?": "hot", "Tuesday at three works": "hot" });
    leadWrites("ada", "Yes, can we talk?");
    await run(HOUR);
    expect(mailKinds()).toEqual(["interested"]);
    let failed = false;
    emailAnswers.set("reply", () => {
      if (failed) return { id: "sent" };
      failed = true;
      throw new Error("HTTP 503");
    });
    leadWrites("ada", "Tuesday at three works");
    await run(HOUR);
    expect(mailKinds().slice(0, 3)).toEqual(["interested", "reply", "reply"]);
    expect(new Set(emails.slice(1).map(({ input }) => input.idempotencyKey)).size).toBe(1);
  });

  test("an owner who answered by hand gets no mail about what they answered", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada");
    leadWrites("ada", "Tell me more");
    await run(4 * MINUTE);
    expect(conversationOf("ada")!.messages.at(-1)!.body).toBe("Tell me more");
    ownerWrites("ada", "Thanks, I will call you.");
    await run(HOUR);
    expect(sentTexts()).toEqual([]);
    expect(emails).toEqual([]);
    // What they write next is news.
    leadWrites("ada", "Great, when?");
    await run(HOUR);
    expect(new Set(emails.map(({ input }) => input.idempotencyKey)).size).toBe(1);
  });

  test("the interest mail is still sent by the next check when this one died right before it", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada");
    reads({ "Yes, can we talk?": "hot" });
    hooks.beforeWrite = (path) => {
      if (path !== "notificationLocks/w-ada-interest") return;
      hooks.beforeWrite = undefined;
      throw new Error("The process died.");
    };
    leadWrites("ada", "Yes, can we talk?");
    await run(40 * MINUTE);
    expect(mailKinds()).toEqual(["interested"]);
    expect(linkedin.messages).toEqual([]);
  });
});

describe("people the owner knows already", () => {
  test("a connection the campaign skipped is not answered by the AI; the owner gets their message", async () => {
    campaign("c", "w", { steps: STEPS, skipExistingConnections: true });
    lead("ada", "c");
    acceptsInvite("ada");
    await run(10 * MINUTE);
    expect(rowOf("c", "ada")).toMatchObject({ status: "stopped", lastError: "Skipped: already a connection." });
    leadWrites("ada", "Lunch on Friday?");
    await run(HOUR);
    expect(linkedin.messages).toEqual([]);
    expect(conversationOf("ada")!.messages.map(({ body }) => body)).toEqual(["Lunch on Friday?"]);
    expect(leadOf("ada").outreachStatus).toBe("replied");
    expect(emails[0]).toMatchObject({ kind: "reply", input: { body: "Lunch on Friday?" } });
  });
});

describe("the label of a reply", () => {
  test("a no that was stored but not read before a crash is not treated like the reply before it", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada");
    reads({ "What does it do?": "question", "Not interested, please stop": "negative" });
    await processInboundMessage(inbound("ada", "What does it do?", "in-1"));
    const read = model.classify;
    model.classify = async () => { throw new Error("The process died."); };
    const refusal = inbound("ada", "Not interested, please stop", "in-2");
    await expect(processInboundMessage(refusal)).rejects.toThrow("The process died.");
    model.classify = read;
    await processInboundMessage(refusal);
    expect(conversationOf("ada")).toMatchObject({ replyIntent: "negative" });
    expect(rowOf("c", "ada")).toMatchObject({ status: "stopped", lastError: "Skipped AI reply (intent: negative)." });
    expect(events.filter(({ kind }) => kind === "classified")).toHaveLength(2);
  });

  test("an interested reply that was stored but not read before a crash still reaches the owner, once", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada");
    reads({ "What does it do?": "question", "Great, call me": "hot" });
    await processInboundMessage(inbound("ada", "What does it do?", "in-1"));
    const read = model.classify;
    model.classify = async () => { throw new Error("The process died."); };
    const interest = inbound("ada", "Great, call me", "in-2");
    await expect(processInboundMessage(interest)).rejects.toThrow("The process died.");
    model.classify = read;
    for (let check = 0; check < 3; check += 1) await processInboundMessage(interest);
    expect(mailKinds()).toEqual(["interested"]);
    expect(emails[0].input.interestSignal).toBe("Great, call me");
  });

  test("a no that is still being read is not answered by the tick that runs next to it", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada");
    reads({ "What does it do?": "question" });
    await processInboundMessage(inbound("ada", "What does it do?", leadWrites("ada", "What does it do?")));
    advance(15 * MINUTE);
    model.classify = async () => {
      await tick();
      return classified({ intent: "negative" })();
    };
    await processInboundMessage(inbound("ada", "Never mind, please stop", leadWrites("ada", "Never mind, please stop")));
    await run(HOUR);
    expect(linkedin.messages).toEqual([]);
    expect(rowOf("c", "ada")).toMatchObject({ status: "stopped", lastError: "Skipped AI reply (intent: negative)." });
  });

  test("a first reply that was stored but not read before a crash is not answered before somebody read it", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada");
    model.classify = async () => { throw new Error("The process died."); };
    leadWrites("ada", "Not interested, please stop");
    await run(4 * MINUTE);
    expect(rowOf("c", "ada").status).toBe("reply_received");
    change("campaignEnrollments", "c-ada", { nextActionAt: iso() });
    await run(10 * MINUTE);
    expect(linkedin.messages).toEqual([]);
    reads({ "Not interested, please stop": "negative" });
    await run(HOUR);
    expect(linkedin.messages).toEqual([]);
    expect(rowOf("c", "ada")).toMatchObject({ status: "stopped", lastError: "Skipped AI reply (intent: negative)." });
  });

  test("a reply that comes in while the model is down is read before it is answered", async () => {
    for (const [says, intent, mails] of [["Not interested, please stop", "negative", []], ["Yes, can we talk?", "hot", ["interested"]]] as const) {
      newWorld();
      campaign("c", "w", { steps: STEPS });
      messagedLead("ada");
      const down = now() + 9 * HOUR;
      const { reply } = model;
      model.classify = async () =>
        now() < down ? classified({ intent: "neutral", confidence: 0.4, failed: true })() : classified({ intent })();
      model.reply = async (input) => {
        if (now() < down) throw new Error("overloaded");
        return reply(input);
      };
      leadWrites("ada", says);
      await run(DAY);
      expect([says, sentTexts(), mailKinds()]).toEqual([says, [], [...mails]]);
      expect(rowOf("c", "ada").status).toBe("stopped");
    }
  });

  test("a reply only the reader fails on is still answered in the end", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada");
    model.classify = classified({ intent: "neutral", confidence: 0.4, failed: true });
    leadWrites("ada", "What does it cost?");
    await run(DAY);
    expect(sentTexts()).toHaveLength(1);
  });

  test("a reply that never gets read is still answered, only later", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada");
    reads({ "What does it do?": "question" });
    await processInboundMessage(inbound("ada", "What does it do?", leadWrites("ada", "What does it do?")));
    model.classify = async () => { throw new Error("The profile could not be loaded."); };
    const asked = now();
    leadWrites("ada", "And what does it cost?");
    await run(3 * HOUR);
    expect(sentTexts()).toEqual(["Thanks for getting back to me."]);
    expect(linkedin.messages[0].at).toBeGreaterThanOrEqual(asked + 30 * MINUTE);
  });

  test("an older reply read again keeps the newest one's label, and mails the owner nothing about it", async () => {
    campaign("c", "w", { steps: STEPS });
    messagedLead("ada");
    const older = inbound("ada", "What does it do?", "in-1");
    reads({ "What does it do?": "question" });
    await processInboundMessage(older);
    reads({ "Send me the PDF then": "warm" }, "The product PDF");
    await processInboundMessage(inbound("ada", "Send me the PDF then", "in-2"));
    const calls = model.calls.length;
    await processInboundMessage(older);
    expect(model.calls).toHaveLength(calls);
    expect(conversationOf("ada")).toMatchObject({ replyIntent: "warm", replyOwnerRequest: "The product PDF" });
    expect(emails.map(({ kind, input }) => [kind, input.message])).toEqual([["owner request", "Send me the PDF then"]]);
  });
});

describe("a person saved in two workspaces of one owner", () => {
  test("their answer goes to the workspace that wrote to them, which then stops its follow-ups", async () => {
    workspace("w2", { ownerId: "w", notificationEmail: OWNER });
    campaign("c", "w", { steps: STEPS, linkedInAccountId: "sender" });
    campaign("c2", "w2", { steps: STEPS, linkedInAccountId: "sender", replyHandling: "handoff" });
    seed("leads", "saved-only", {
      id: "saved-only", workspaceId: "w", groupIds: ["group-saved"], name: "ada Lead", linkedInUrl: profileUrl("ada"),
      providerProfileId: memberId("ada"), outreachStatus: "new", createdAt: iso(-DAY), updatedAt: iso(-DAY),
    });
    messagedLead("ada", "c2", { nextActionAt: iso(30 * MINUTE) });
    leadWrites("ada", "What does it cost?");
    await run(2 * HOUR);
    expect(leadOf("saved-only").outreachStatus).toBe("new");
    expect(conversationOf("saved-only")).toBeUndefined();
    expect(conversationOf("ada", "w2")!.messages.map(({ body }) => body)).toEqual(["First message.", "What does it cost?"]);
    expect(rowOf("c2", "ada").status).toBe("replied");
    expect(linkedin.messages).toEqual([]);
  });

  test("someone nobody wrote to is still found, in the workspace that was asked first", async () => {
    workspace("w2", { ownerId: "w" });
    for (const [id, workspaceId] of [["in-w2", "w2"], ["in-w", "w"]]) {
      seed("leads", id, { id, workspaceId, groupIds: [], name: "ada", linkedInUrl: profileUrl("ada"), providerProfileId: memberId("ada"), outreachStatus: "new" });
    }
    const find = (workspaceId: string) => findLeadForInboundEvent({ workspaceId, providerProfileId: memberId("ada"), matchPendingAcceptance: true });
    expect((await find("w"))?.id).toBe("in-w");
    expect((await find("w2"))?.id).toBe("in-w2");
  });
});

describe("somebody else with the name of a lead", () => {
  test("their message is not the lead's answer: the sequence goes on and the AI does not write to them", async () => {
    campaign("c", "w", { steps: STEPS.slice(0, 5) });
    messagedLead("ada", "c", {}, { name: "Grace Hopper" });
    acceptsInvite("grace-hopper");
    leadWrites("grace-hopper", "Are you coming on Friday?");
    await run(HOUR);
    expect(linkedin.messages.map(({ to, text }) => [to, text])).toEqual([[memberId("ada"), "Second message."]]);
    expect(leadOf("ada").outreachStatus).toBe("messaged");
    expect(emails).toEqual([]);
  });

  test("becoming a connection does not start the lead's messages", async () => {
    campaign("c", "w", { steps: STEPS });
    lead("ada", "c", { status: "connection_sent", currentStepIndex: 1, connectionSentAt: iso(-HOUR), nextActionAt: iso(20 * DAY) },
      { outreachStatus: "invited", name: "Grace Hopper" });
    invitePending("ada");
    acceptsInvite("grace-hopper");
    await run(3 * HOUR);
    expect(rowOf("c", "ada").status).toBe("connection_sent");
    expect(linkedin.messages).toEqual([]);
  });

  const classic = memberId("ada");
  const event = { providerProfileId: classic, linkedInUrl: profileUrl("ada-l"), name: "Ada Lovelace" };
  const picks = (lead: LinkedInIdentity, identity: LinkedInIdentity = event) =>
    pickLeadForProviderIdentity([{ name: "Ada Lovelace", ...lead }], identity) !== null;

  test("two ids of the same kind that differ are two people", () => {
    expect(picks({ providerProfileId: memberId("grace") })).toBe(false);
    expect(picks({ linkedInUrl: profileUrl("ada-lovelace-7") })).toBe(false);
    for (const [ours, theirs] of [["ACwAAAdaOne", "ACwAAAdaTwo"], ["AEMAAAdaOne", "AEkAAAdaTwo"], ["81230", "81231"], ["urn:li:member:81230", "81231"]]) {
      expect(picks({ providerProfileId: ours }, { providerProfileId: theirs, name: "Ada Lovelace" })).toBe(false);
    }
  });

  test("ids of different kinds say nothing, so the name still finds the lead", () => {
    const salesUrl = "https://www.linkedin.com/sales/lead/ACwAAAda,NAME_SEARCH,x1y2";
    expect(picks({ providerProfileId: "ACwAAAda", linkedInUrl: salesUrl })).toBe(true);
    expect(picks({ linkedInUrl: profileUrl("ada-l-2") }, { providerProfileId: classic, name: "Ada Lovelace" })).toBe(true);
    expect(picks({ providerProfileId: "81230" })).toBe(true);
    // Public names that only begin like an id.
    expect(picks({ linkedInUrl: profileUrl("acosta") }, { providerProfileId: classic, name: "Ada Lovelace" })).toBe(true);
    expect(picks({ linkedInUrl: profileUrl("aeva") }, { providerProfileId: "AEMAAAdaOne", name: "Ada Lovelace" })).toBe(true);
  });

  test("a public name with accents is the same name however it was written", () => {
    expect(picks({ linkedInUrl: profileUrl("ada-lovelacé") }, { publicIdentifier: "ada-lovelacé", name: "Ada Lovelace" })).toBe(true);
    expect(picks({ linkedInUrl: profileUrl("100%-ada") }, { publicIdentifier: "ada-100%", name: "Ada Lovelace" })).toBe(false);
  });

  test("two leads with one name are still not told apart by it", () => {
    const leads = [{ id: "a", name: "Ada Lovelace", providerProfileId: memberId("grace") }, { id: "b", name: "Ada Lovelace" }];
    expect(pickLeadForProviderIdentity(leads, event)).toBeNull();
  });
});

describe("mail about a hand-off campaign", () => {
  test("of several messages in a row the last one always reaches the owner", async () => {
    const said = ["Hello", "I looked at it", "Booked for Tuesday"];
    for (const start of [0, 1, 2, 3, 4, 5]) {
      for (const later of [[1, 2], [3, 4], [5, 9], [5, 12], [8, 15]]) {
        newWorld();
        campaign("c", "w", { steps: STEPS, replyHandling: "handoff" });
        messagedLead("ada");
        const at = [start, ...later.map((minutes) => start + minutes)];
        for (let minute = 0; minute < 60; minute += 1) {
          if (at.includes(minute)) leadWrites("ada", said[at.indexOf(minute)]);
          if (minute % 2 === 0) await tick();
          advance(MINUTE);
        }
        const mailed = [...new Map(emails.map(({ input }) => [input.idempotencyKey, input.body])).values()];
        expect([at, mailed.at(-1)]).toEqual([at, "Booked for Tuesday"]);
      }
    }
  });

  for (const notifyOnReply of [true, false]) {
    test(`a lead who confirms a meeting is ${notifyOnReply ? "one mail" : "no mail when the owner switched it off"}`, async () => {
      campaign("c", "w", { steps: STEPS, replyHandling: "handoff", notifyOnReply });
      messagedLead("ada");
      reads({ "Booked for Tuesday": "meeting_booked" });
      await processInboundMessage(inbound("ada", "Booked for Tuesday", "in-1"));
      expect(mailKinds()).toEqual(notifyOnReply ? ["reply"] : []);
    });
  }

  test("a meeting the AI booked is still mailed, also when a hand-off campaign wrote to the lead too", async () => {
    campaign("c", "w", { steps: STEPS, groupId: "g", replyHandling: "ai_until_booked" });
    campaign("hand", "w", { steps: STEPS, groupId: "g", replyHandling: "handoff", notifyOnReply: false });
    messagedLead("ada", "c");
    lead("ada", "hand", { status: "message_sent", currentStepIndex: 3 });
    reads({ "Booked for Tuesday": "meeting_booked" });
    await processInboundMessage(inbound("ada", "Booked for Tuesday", "in-1"));
    expect(mailKinds()).toEqual(["interested"]);
  });
});
