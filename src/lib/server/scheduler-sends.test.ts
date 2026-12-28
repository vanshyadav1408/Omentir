// Every invite, message and AI reply leaves from a customer's own LinkedIn
// account and cannot be taken back. These tests run the real tick on an
// in-memory database and a small LinkedIn: what goes out, how often, in which
// order, and what Omentir remembers when something gets in the way.
import { beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  account, acceptsInvite, advance, agent, AI_STEPS, campaign, change, DAY, emails, events, hooks, HOUR, invitePending, iso, lead, leadOf, leadWrites,
  linkedin, loadScheduler, memberId, MINUTE, model, MONDAY, now, ownAccountId, ownerWrites, refused, remove, rowOf, rows, run, seed, setClock, startWorld, stored,
  tick, timedOut, workspace, type LinkedInCall,
} from "./test-scheduler";
import type { Campaign, CampaignEnrollment, CampaignStep, Conversation, Lead } from "./types";

const { executeScheduledActionNow, runAutomationTick } = await loadScheduler();
const { resumeAgent, resumeCampaign, setInviteCooldown, stopLeadOutreach, updateCampaign, updateWorkspaceSettings } = await import("./data");
const { remapStepIndex } = await import("./enrollment-remap");
const { saveScheduledMessageEdit } = await import("./scheduled-actions");
const { USER_STOPPED_OUTREACH_ERROR } = await import("./reply-automation-policy");
const { zonedParts } = await import("./send-schedule");

// Some of these live through days, or through one send thirty times.
setDefaultTimeout(60_000);
beforeEach(() => startWorld());

// Every message has words of its own, so one sent twice or skipped shows.
const STEPS: CampaignStep[] = [
  { id: "connect", type: "connect", includeNote: false, noteTemplate: "" },
  { id: "wait", type: "wait", delayMinutes: 60 },
  { id: "first", type: "message", messageTemplate: "First {{firstName}}" },
  { id: "wait-again", type: "wait", delayMinutes: 24 * 60 },
  { id: "second", type: "message", messageTemplate: "Second {{firstName}}" },
];

const texts = (person = "ada") =>
  linkedin.messages.filter((message) => message.to === memberId(person)).map((message) => message.text);
const storedTexts = (person = "ada") =>
  (stored<Conversation>("conversations", `w-${person}`)?.messages ?? [])
    .filter((message) => message.direction === "outbound").map((message) => message.body);
const counted = (kind: "invites" | "messages") =>
  rows<Record<string, number>>("usageDays").reduce((sum, day) => sum + (day.linkedInAccountId ? day[kind] || 0 : 0), 0);
const live = () =>
  rows<CampaignEnrollment>("campaignEnrollments").filter((row) => !["stopped", "replied"].includes(row.status));

// One customer, one LinkedIn account, one agent with its campaign "c".
function customer(steps = STEPS, extra: Partial<Campaign> = {}) {
  workspace("w");
  account("sender", "w");
  agent("a", "w");
  campaign("c", "w", { groupId: "group-a", linkedInAccountId: "sender", steps, ...extra });
  model.message = async (input) => `Written ${(input as { sequencePosition: number }).sequencePosition}`;
  model.reply = async (input) => {
    const { conversation } = input as { conversation: Conversation["messages"] };
    return `Answer to: ${conversation.findLast((message) => message.direction === "inbound")?.body}`;
  };
}

// A lead whose first message is due: invited, accepted, and waited.
const acceptedLead = (id: string, extra: Partial<CampaignEnrollment> = {}) =>
  lead(id, "c", { status: "connected", currentStepIndex: 2, connectionSentAt: iso(-DAY), ...extra }, { sourceAgentId: "a", outreachStatus: "connected" });

// What the reply check leaves behind when a lead writes.
function stores(text: string, person = "ada", at = 0) {
  const id = leadWrites(person, text, "sender", now() + at);
  const conversation = stored<Conversation>("conversations", `w-${person}`);
  seed("conversations", `w-${person}`, {
    workspaceId: "w", leadId: person, campaignId: "c", userId: "w", status: "open", createdAt: iso(at),
    replyIntent: "neutral", replyIntentConfidence: 0.9, ...conversation, id: `w-${person}`, updatedAt: iso(at),
    messages: [...(conversation?.messages ?? []), { id, direction: "inbound", senderName: person, body: text, createdAt: iso(at) }],
  });
  const row = rowOf("c", person);
  if (row && row.status !== "queued") {
    change("campaignEnrollments", row.id, { status: "reply_received", nextActionAt: iso(at) });
  }
  change("leads", person, { outreachStatus: "replied" });
}

// Goes from one planned time to the next until nothing is planned any more. An
// accepted invite is noticed by the checks in between.
async function finish() {
  for (let turn = 0; turn < 60 && live().length; turn += 1) {
    const next = Math.min(...live().map((row) => row.status === "connection_sent" ? now() + HOUR : Date.parse(row.nextActionAt)));
    advance(Math.max(2 * MINUTE, next - now()));
    await tick();
  }
}

// ---- One send, and something that happens at any moment of it ----

type Send = "invite" | "written message" | "AI message" | "AI reply";
const SENDS: Send[] = ["invite", "written message", "AI message", "AI reply"];

// Ada's next send is due now.
function due(send: Send) {
  startWorld();
  customer(send === "written message" ? STEPS : AI_STEPS);
  if (send === "invite") lead("ada", "c", {}, { sourceAgentId: "a" });
  else acceptedLead("ada");
  if (send === "AI reply") stores("Tell me more?");
}

// Calls event at the n-th moment of the tick: before a write to the database,
// before and after a LinkedIn call, after the model wrote. Returns the moments.
function interrupt(at: number, event: () => void) {
  const moments: string[] = [];
  const pass = (moment: string) => {
    if (moments.push(moment) === at + 1) event();
  };
  hooks.beforeWrite = (path) => pass(`write ${path}`);
  linkedin.before = (call: LinkedInCall) => pass(`before ${call.operation}`);
  linkedin.after = (call: LinkedInCall) => pass(`after ${call.operation}`);
  for (const kind of ["note", "message", "reply"] as const) {
    const write = model[kind];
    model[kind] = async (input) => {
      const text = await write(input);
      pass(`the model wrote the ${kind}`);
      return text;
    };
  }
  return moments;
}

function undisturbed() {
  hooks.beforeWrite = undefined;
  linkedin.before = undefined;
  linkedin.after = undefined;
}

// Sends Ada's message once for every moment between the account's send slot and
// the log line at the end, with the event in it, then runs what is still
// planned. check() says what must be true. "calling": LinkedIn had the send
// already. "looked": the last look before that call was over.
async function atEveryMoment(
  send: Send,
  event: () => void,
  check: (moment: { looked: boolean; calling: boolean }) => unknown,
  after: () => unknown = () => undefined,
) {
  due(send);
  const names = interrupt(-1, () => undefined);
  await tick();
  undisturbed();
  const from = names.indexOf("write actionSpacing/sender");
  const to = names.findIndex((name, index) => index > from && name.startsWith("write automationRuns/"));
  const call = names.indexOf(send === "invite" ? "before invite" : "before message");
  const look = names.lastIndexOf("write campaignEnrollments/c-ada", call);
  const wrong: string[] = [];
  for (let at = from; at < to; at += 1) {
    due(send);
    interrupt(at, event);
    await tick();
    undisturbed();
    await after();
    await finish();
    try {
      check({ looked: at >= look, calling: at >= call });
    } catch (error) {
      wrong.push(`${names[at]}: ${(error as Error).message.replace(/\s+/g, " ")}`);
    }
  }
  expect(wrong).toEqual([]);
}

// The whole of what must have reached the lead in the end.
const WHOLE: Record<Send, string[]> = {
  invite: ["Written 1", "Written 2"],
  "written message": ["First ada", "Second ada"],
  "AI message": ["Written 1", "Written 2"],
  "AI reply": ["Answer to: Tell me more?"],
};
async function acceptOnceInvited() {
  // One whose answer got lost is looked up after 15 minutes.
  for (let turn = 0; turn < 40 && rowOf("c", "ada").status !== "connection_sent"; turn += 1) {
    advance(5 * MINUTE);
    await tick();
  }
  acceptsInvite("ada");
}
function everythingOnce(send: Send) {
  if (send === "invite") expect(linkedin.invites).toHaveLength(1);
  expect(texts()).toEqual(WHOLE[send]);
  expect(storedTexts()).toEqual(WHOLE[send]);
  expect(rowOf("c", "ada")).toMatchObject({ status: send === "AI reply" ? "replied" : "stopped" });
  expect(rowOf("c", "ada").pendingAction).toBeUndefined();
  expect(leadOf("ada").outreachStatus).toBe(send === "AI reply" ? "replied" : "messaged");
}

// ---- The owner or the lead does something while a send is on its way ----

for (const send of SENDS) {
  test(`a Stop at any moment of a send is kept, and nothing follows it (${send})`, async () => {
    let leadStatus: string;
    await atEveryMoment(send, () => {
      // The claim stays on the row: a Stop cannot know whether the send left.
      change("campaignEnrollments", "c-ada", { status: "stopped", lastError: USER_STOPPED_OUTREACH_ERROR });
      if (leadOf("ada").outreachStatus === "new") change("leads", "ada", { outreachStatus: "stopped" });
      leadStatus = leadOf("ada").outreachStatus;
    }, ({ calling }) => {
      const row = rowOf("c", "ada");
      expect(linkedin.invites.length + linkedin.messages.length).toBe(calling ? 1 : 0);
      expect({ status: row.status, reason: row.lastError, claim: row.pendingAction })
        .toEqual({ status: "stopped", reason: USER_STOPPED_OUTREACH_ERROR, claim: undefined });
      // What did go out is known all the same.
      if (send === "invite") expect(Boolean(row.connectionSentAt)).toBe(calling);
      else expect(storedTexts()).toEqual(texts());
      expect(counted(send === "invite" ? "invites" : "messages")).toBe(calling ? 1 : 0);
      if (send === "invite") expect(leadOf("ada").outreachStatus).toBe(leadStatus as Lead["outreachStatus"]);
    });
  });
}

for (const send of ["written message", "AI message", "AI reply"] as const) {
  test(`a lead who writes at any moment of a send gets one answer and no more of the sequence (${send})`, async () => {
    await atEveryMoment(send, () => stores("One more thing"), ({ looked, calling }) => {
      expect(texts().at(-1)).toBe("Answer to: One more thing");
      // An answer that takes their row back is noticed up to the call itself.
      expect(texts().length).toBe((send === "AI reply" ? looked : calling) ? 2 : 1);
      expect(storedTexts().toSorted()).toEqual(texts().toSorted());
      expect({ row: rowOf("c", "ada").status, lead: leadOf("ada").outreachStatus }).toEqual({ row: "replied", lead: "replied" });
    });
  });
}

test("an invite accepted the moment it arrives leads to every message of the sequence once", async () => {
  await atEveryMoment("invite", () => {
    if (linkedin.invites.length) acceptsInvite("ada");
  }, () => everythingOnce("invite"), acceptOnceInvited);
});

// Switches that hold everything, and what switches them back on a day later.
const HOLDS: Record<string, { hold: () => void; release: () => unknown }> = {
  "pausing the agent": {
    hold: () => change("agents", "a", { status: "paused" }),
    release: () => resumeAgent("w", "a"),
  },
  "pausing the campaign": {
    hold: () => change("campaigns", "c", { status: "paused", updatedAt: iso(1) }),
    release: () => resumeCampaign("w", "c"),
  },
  "switching outreach off": {
    hold: () => change("workspaces", "w", { settings: { ...stored<{ settings: object }>("workspaces", "w")!.settings, outreachPaused: true } }),
    release: () => updateWorkspaceSettings("w", { outreachPaused: false }),
  },
};
for (const [name, { hold, release }] of Object.entries(HOLDS)) {
  for (const send of SENDS) {
    test(`${name} at any moment of a send holds it, and nothing is lost or repeated afterwards (${send})`, async () => {
      let sentWhileHeld = 0;
      await atEveryMoment(send, hold, ({ looked }) => {
        expect(sentWhileHeld).toBe(looked ? 1 : 0);
        everythingOnce(send);
        expect(rowOf("c", "ada").pausedDeferredAt).toBeUndefined();
      }, async () => {
        for (let hours = 0; hours < 26; hours += 2) {
          advance(2 * HOUR);
          await tick();
        }
        sentWhileHeld = linkedin.invites.length + linkedin.messages.length;
        await release();
        if (send === "invite") await acceptOnceInvited();
      });
    });
  }
}

// What saving another sequence does: new steps, and every row on its new number.
function edits(change_: (steps: CampaignStep[]) => CampaignStep[]) {
  return () => {
    const { steps } = stored<Campaign>("campaigns", "c")!;
    const next = change_(steps);
    change("campaigns", "c", { steps: next, updatedAt: iso(1) });
    const row = rowOf("c", "ada");
    change("campaignEnrollments", row.id, { currentStepIndex: remapStepIndex(steps, next, row.currentStepIndex) });
  };
}
const without = (...ids: string[]) => edits((steps) => steps.filter((step) => !ids.includes(step.id)));
const between = (person = "ada") => {
  const [first, second] = linkedin.messages.filter((message) => message.to === memberId(person));
  return second && (second.at - first.at) / HOUR;
};

test("a message taken out of the sequence before it left is not sent, and the next one keeps its wait", async () => {
  await atEveryMoment("written message", without("first"), ({ looked }) => {
    expect(texts()).toEqual(looked ? ["First ada", "Second ada"] : ["Second ada"]);
    if (looked) expect(between()).toBeGreaterThanOrEqual(24);
  });
});

test("a sequence saved again under new step ids does not repeat the message that was on its way", async () => {
  await atEveryMoment("written message", edits((steps) => steps.map((step) => ({ ...step, id: `new-${step.id}` }))), () => {
    expect(texts()).toEqual(["First ada", "Second ada"]);
    expect(between()).toBeGreaterThanOrEqual(24);
  });
});

test("a wait taken out while a message was on its way still leaves a day between two messages", async () => {
  const waitGone = without("wait-again");
  await atEveryMoment("written message", () => {
    if (rowOf("c", "ada").pendingAction) waitGone();
  }, () => {
    expect(texts()).toEqual(["First ada", "Second ada"]);
    expect(between()).toBeGreaterThanOrEqual(24);
  });
});

test("a message added in front while an invite is on its way is sent in its place", async () => {
  const intro = edits((steps) => [
    ...steps.slice(0, 2), { id: "intro", type: "message", messageTemplate: "Intro {{firstName}}" },
    { id: "wait-intro", type: "wait", delayMinutes: 60 }, ...steps.slice(2),
  ]);
  await atEveryMoment("invite", intro, () => {
    expect(linkedin.invites).toHaveLength(1);
    expect(texts()).toEqual(["Intro ada", "Written 2", "Written 3"]);
  }, acceptOnceInvited);
});

test("taking the wait out while the message behind it is being prepared does not skip that message", async () => {
  customer(AI_STEPS);
  acceptedLead("ada", { currentStepIndex: 1 });
  const write = model.message;
  model.message = async (input) => {
    model.message = write;
    without("wait")();
    return write(input);
  };
  await tick();
  await finish();
  expect(texts()).toEqual(["Written 1", "Written 2"]);
});

test("a message the owner rewrites goes out in their words, or they are told it already left", async () => {
  // The model is still writing: their words win.
  due("AI message");
  model.message = async () => {
    await saveScheduledMessageEdit("w", "c-ada", "first", "My own words");
    return "Written 1";
  };
  await tick();
  undisturbed();
  advance(5 * MINUTE);
  await tick();
  expect(texts()).toEqual(["My own words"]);

  // On its way: the save is refused.
  due("AI message");
  let refusal = "";
  linkedin.before = async ({ operation }) => {
    if (operation !== "message") return;
    await saveScheduledMessageEdit("w", "c-ada", "first", "My own words").catch((error: Error) => { refusal = error.message; });
  };
  await tick();
  expect(refusal).toBe("This message has already been sent.");
  expect(texts()).toEqual(["Written 1"]);
});

test("a person whose campaign is deleted while their invite is on its way is not invited again by another one", async () => {
  await atEveryMoment("invite", () => {
    remove("campaignEnrollments", "c-ada");
    change("campaigns", "c", { status: "paused" });
    campaign("other", "w", { groupId: "group-a", steps: AI_STEPS });
  }, () => {
    expect(linkedin.invites).toHaveLength(1);
  }, async () => {
    advance(10 * MINUTE);
    await tick();
    advance(10 * MINUTE);
    await tick();
  });
});

// ---- Something breaks while a send is on its way ----

for (const send of SENDS) {
  test(`a database write that fails at any moment of a send neither repeats it nor strands the lead (${send})`, async () => {
    await atEveryMoment(send, () => {
      throw new Error("14 UNAVAILABLE");
    }, () => everythingOnce(send), send === "invite" ? acceptOnceInvited : undefined);
  });

  test(`a process that dies at any moment of a send neither repeats it nor strands the lead (${send})`, async () => {
    const gone = () => {
      const die = () => {
        throw new Error("the process is gone");
      };
      hooks.beforeWrite = die;
      linkedin.before = die;
      die();
    };
    await atEveryMoment(send, gone, () => everythingOnce(send), async () => {
      // The lock of a dead tick runs out after three minutes.
      advance(4 * MINUTE);
      await tick();
      if (send === "invite") await acceptOnceInvited();
    });
  });
}

// ---- The answer to a send is lost ----

const callOf = (send: Send) => (send === "invite" ? "invite" : "message");
const sentTo = (person = "ada") =>
  [...linkedin.invites, ...linkedin.messages].filter((sent) => sent.to === memberId(person));

// The next send runs into a timeout: before LinkedIn got it, or after.
function answerIsLost(send: Send, moment: "before" | "after") {
  linkedin[moment] = ({ operation }: LinkedInCall) => {
    if (operation !== callOf(send)) return;
    linkedin[moment] = undefined;
    throw timedOut();
  };
}

for (const send of SENDS) {
  test(`a send whose answer got lost is found on LinkedIn and recorded once, with the time it left (${send})`, async () => {
    due(send);
    const left = iso();
    answerIsLost(send, "after");
    await run(20 * MINUTE);
    expect(sentTo()).toHaveLength(1);
    expect(counted(send === "invite" ? "invites" : "messages")).toBe(1);
    if (send === "invite") {
      expect(rowOf("c", "ada")).toMatchObject({ status: "connection_sent", connectionSentAt: left, connectionNote: linkedin.invites[0].note });
      acceptsInvite("ada");
    } else {
      expect(stored<Conversation>("conversations", "w-ada")!.messages.findLast((message) => message.direction === "outbound")?.createdAt).toBe(left);
    }
    await finish();
    everythingOnce(send);
  });

  test(`a send that never reached LinkedIn goes out later, once LinkedIn was asked (${send})`, async () => {
    due(send);
    const failedAt = now();
    answerIsLost(send, "before");
    await run(30 * MINUTE);
    expect(sentTo()).toHaveLength(1);
    expect(sentTo()[0].at - failedAt).toBeGreaterThanOrEqual(15 * MINUTE);
    if (send === "invite") await acceptOnceInvited();
    await finish();
    everythingOnce(send);
  });

  test(`a send LinkedIn can say nothing about is neither repeated nor asked about all the time (${send})`, async () => {
    due(send);
    answerIsLost(send, "after");
    await tick();
    const asked = linkedin.calls.length;
    linkedin.before = ({ operation, person }) => {
      if (operation === "sent invites" || (person === memberId("ada") && operation !== callOf(send))) throw refused(500);
    };
    await run(10 * HOUR);
    expect(sentTo()).toHaveLength(1);
    expect(linkedin.calls.slice(asked).filter(({ person }) => person === memberId("ada")).length).toBeLessThanOrEqual(8);
    undisturbed();
    if (send === "invite") await acceptOnceInvited();
    await finish();
    everythingOnce(send);
  });
}

test("an invite that was accepted before its lost answer was looked up leads to the first message", async () => {
  due("invite");
  answerIsLost("invite", "after");
  await tick();
  acceptsInvite("ada");
  await finish();
  everythingOnce("invite");
});

test("a lead who accepted and answered while their invite was still lost gets an answer", async () => {
  due("invite");
  change("campaignEnrollments", "c-ada", { nextActionAt: iso(46 * MINUTE) });
  await run(46 * MINUTE);
  answerIsLost("invite", "after");
  await tick();
  advance(2 * MINUTE);
  acceptsInvite("ada");
  leadWrites("ada", "Thanks for the invite");
  // The hourly reply check stores it before the invite is looked up, and reads
  // only the last minutes again the next time.
  await run(3 * HOUR);
  expect(texts()).toEqual(["Answer to: Thanks for the invite"]);
  expect(rowOf("c", "ada")).toMatchObject({ status: "replied", connectionSentAt: iso(-3 * HOUR - 2 * MINUTE) });
});

for (const moment of ["before", "after"] as const) {
  test(`a lead who writes while our message gets lost is answered, and gets that message no second time (${moment})`, async () => {
    due("written message");
    linkedin[moment] = ({ operation }) => {
      if (operation !== "message") return;
      linkedin[moment] = undefined;
      stores("One more thing");
      throw timedOut();
    };
    await tick();
    await finish();
    expect(texts()).toEqual([...(moment === "after" ? ["First ada"] : []), "Answer to: One more thing"]);
    expect(rowOf("c", "ada").status).toBe("replied");
  });
}

test("a person the owner invited by hand is not invited again, and that invite counts from its own day", async () => {
  customer();
  lead("ada", "c");
  invitePending("ada", now() - 3 * DAY);
  linkedin.before = ({ operation }) => {
    if (operation === "invite") throw refused(422, "errors/cannot_resend_yet");
  };
  await run(2 * HOUR);
  expect(rowOf("c", "ada")).toMatchObject({ status: "connection_sent", currentStepIndex: 1, connectionSentAt: iso(-3 * DAY - 2 * HOUR) });
  expect(leadOf("ada").outreachStatus).toBe("invited");
  expect(linkedin.calls.filter(({ operation }) => operation === "invite")).toHaveLength(1);
});

test("a send that is lost again and again is tried less and less", async () => {
  due("written message");
  linkedin.before = ({ operation }) => {
    if (operation === "message") throw timedOut();
  };
  await run(DAY);
  const tries = linkedin.calls.filter(({ operation }) => operation === "message").length;
  expect(tries).toBeGreaterThanOrEqual(2);
  expect(tries).toBeLessThanOrEqual(4);
  undisturbed();
  await finish();
  expect(texts()).toEqual(["First ada", "Second ada"]);
});

// Before lost sends were looked up, a lead was parked with this text for good,
// some of them already on the step behind the invite.
const PARKED = "Unconfirmed provider send: The operation timed out.";
for (const currentStepIndex of [0, 1]) {
  test(`an invite parked as unconfirmed long ago is settled by what LinkedIn says (step ${currentStepIndex})`, async () => {
    const parked = () => {
      startWorld();
      customer();
      lead("ada", "c", { status: "error", lastError: PARKED, currentStepIndex });
    };
    parked();
    invitePending("ada", now() - 5 * DAY);
    await run(10 * MINUTE);
    expect(sentTo()).toHaveLength(0);
    expect(rowOf("c", "ada")).toMatchObject({ status: "connection_sent", currentStepIndex: 1, connectionSentAt: iso(-5 * DAY - 10 * MINUTE) });

    parked();
    acceptsInvite("ada");
    await finish();
    expect(linkedin.invites).toHaveLength(0);
    expect(texts()).toEqual(["First ada", "Second ada"]);

    parked();
    await acceptOnceInvited();
    await finish();
    expect(linkedin.invites).toHaveLength(1);
    expect(texts()).toEqual(["First ada", "Second ada"]);
  });
}

// The setting new lead finders have: whoever accepted a forgotten invite would
// be left out as somebody the owner knew before.
test("an invite parked as unconfirmed is still looked up after LinkedIn was signed out for some hours", async () => {
  customer(STEPS, { skipExistingConnections: true });
  lead("ada", "c", { status: "error", lastError: PARKED });
  acceptsInvite("ada");
  change("linkedinAccounts", "sender", { status: "disconnected" });
  await run(3 * HOUR);
  change("linkedinAccounts", "sender", { status: "connected" });
  await finish();
  expect(linkedin.invites).toHaveLength(0);
  expect(texts()).toEqual(["First ada", "Second ada"]);
});

test("an invite parked as unconfirmed is looked up on the account that sent it, also when the campaign has another one by then", async () => {
  customer();
  account("second", "w");
  lead("ada", "c", { status: "error", lastError: PARKED });
  invitePending("ada", now() - 5 * DAY);
  await updateCampaign("w", "c", { linkedInAccountId: "second" });
  await run(DAY);
  expect(linkedin.invites).toHaveLength(0);
  expect(rowOf("c", "ada")).toMatchObject({ status: "connection_sent", linkedInAccountId: "sender" });
});

test("a message parked as unconfirmed long ago is not taken for an invite when the sequence has none", async () => {
  customer(STEPS.slice(2));
  lead("ada", "c", { status: "error", lastError: PARKED });
  acceptsInvite("ada");
  await finish();
  expect(texts()).toEqual(["First ada", "Second ada"]);
  expect(rowOf("c", "ada").connectionSentAt).toBeUndefined();
});

test("a lead whose AI answer was parked as unconfirmed long ago still gets one, unless it did arrive", async () => {
  const parked = () => {
    startWorld();
    customer(AI_STEPS);
    lead("ada", "c", { status: "message_sent", currentStepIndex: 5 }, { outreachStatus: "messaged" });
    stores("Tell me more?", "ada", -5 * DAY);
    change("campaignEnrollments", "c-ada", { status: "error", lastError: PARKED });
  };
  parked();
  await run(HOUR);
  expect(texts()).toEqual(["Answer to: Tell me more?"]);
  expect(rowOf("c", "ada").status).toBe("replied");

  parked();
  ownerWrites("ada", "The answer that got lost", "sender", now() - 5 * DAY + MINUTE);
  await run(HOUR);
  expect(texts()).toEqual([]);
  expect(rowOf("c", "ada").status).toBe("stopped");
});

for (const send of ["written message", "AI reply"] as const) {
  test(`our own message whose answer got lost is not taken for one the owner wrote (${send})`, async () => {
    due(send);
    answerIsLost(send, "after");
    await tick();
    // The reply check reads the inbox, with our message in it, before the
    // sequence can ask for the chat.
    linkedin.before = ({ operation }) => {
      if (operation === "find chat") throw refused(500);
    };
    await run(3 * HOUR);
    expect(linkedin.calls.some(({ operation }) => operation === "inbox")).toBe(true);
    undisturbed();
    await finish();
    everythingOnce(send);
  });
}

// ---- One lead that cannot be served must not cost the others their turn ----

test("an answer that keeps failing does not take the send slots of the account", async () => {
  customer();
  lead("ada", "c", { status: "message_sent", currentStepIndex: 5 }, { outreachStatus: "messaged" });
  stores("Tell me more?");
  for (let index = 0; index < 60; index += 1) lead(`p${index}x`, "c");
  const { reply } = model;
  model.reply = async () => {
    throw new Error("The model is not available.");
  };
  await run(4 * HOUR);
  // The first 30 minutes and every slot but the few for the answer.
  expect(linkedin.invites.length).toBeGreaterThanOrEqual(28);
  expect(model.calls.filter(({ kind }) => kind === "reply").length).toBeLessThanOrEqual(4);
  model.reply = reply;
  await run(6 * HOUR);
  expect(texts()).toEqual(["Answer to: Tell me more?"]);
});

for (const send of ["written message", "AI reply"] as const) {
  test(`a chat LinkedIn cannot open does not take the send slots of the account (${send})`, async () => {
    due(send);
    for (let index = 0; index < 60; index += 1) lead(`p${index}x`, "c");
    linkedin.before = ({ operation, person }) => {
      if (operation === "find chat" && person === memberId("ada")) throw refused(500);
    };
    await run(4 * HOUR);
    expect(linkedin.invites.length).toBeGreaterThanOrEqual(28);
    expect(sentTo()).toHaveLength(0);
    linkedin.before = undefined;
    await run(DAY);
    expect(texts().length).toBeGreaterThanOrEqual(1);
  });
}

test("a lead whose answer is not stored yet leaves every other send slot to the rest", async () => {
  customer();
  acceptedLead("ada");
  for (let index = 0; index < 60; index += 1) lead(`p${index}x`, "c");
  leadWrites("ada", "Sounds good");
  linkedin.before = ({ operation }) => {
    if (operation === "inbox") throw refused(500);
  };
  await run(2 * HOUR);
  expect(texts()).toEqual([]);
  expect(linkedin.invites.length).toBeGreaterThanOrEqual(10);
});

test("one customer's deleted, broken and failing leads do not end the turn of the next customer", async () => {
  customer();
  lead("gone", "c");
  remove("leads", "gone");
  lead("lost", "c");
  change("campaignEnrollments", "c-lost", { campaignId: "never-existed" });
  lead("past", "c", { currentStepIndex: 99 });
  lead("deleted", "c");
  lead("failing", "c");
  // Customers take turns, so most of these come behind the failing ones.
  workspace("v");
  const next = ["bob", "cy", "dee", "eve", "fay", "gus"];
  for (const id of next) {
    account(`of-${id}`, "v");
    campaign(`d-${id}`, "v", { steps: STEPS, linkedInAccountId: `of-${id}` });
    lead(id, `d-${id}`);
  }
  linkedin.before = ({ person }) => {
    if (person === memberId("deleted")) remove("campaignEnrollments", "c-deleted");
  };
  hooks.beforeWrite = (path) => {
    if (path === "campaignEnrollments/c-failing") throw new Error("14 UNAVAILABLE");
  };
  await tick();
  for (const id of next) {
    expect(sentTo(id)).toHaveLength(1);
    expect(rowOf(`d-${id}`, id).status).toBe("connection_sent");
  }
});

// ---- Run now ----

for (const send of SENDS) {
  test(`Run now next to a tick that still holds an old copy of the lead sends once (${send})`, async () => {
    due(send);
    // The tick answers Bob first, from another account, while the owner presses
    // Run now for Ada.
    account("other", "w");
    lead("bob", "c", { status: "message_sent", currentStepIndex: 5, linkedInAccountId: "other", nextActionAt: iso(-HOUR) }, { outreachStatus: "messaged" });
    stores("Hello?", "bob", -HOUR);
    const { reply } = model;
    model.reply = async (input) => {
      model.reply = reply;
      await executeScheduledActionNow("w", "c-ada");
      return reply(input);
    };
    await tick();
    expect(sentTo("bob")).toHaveLength(1);
    expect(sentTo()).toHaveLength(1);
    if (send === "invite") await acceptOnceInvited();
    await finish();
    everythingOnce(send);
  });

  test(`Run now pressed twice at once sends once (${send})`, async () => {
    due(send);
    await Promise.allSettled([executeScheduledActionNow("w", "c-ada"), executeScheduledActionNow("w", "c-ada")]);
    expect(sentTo()).toHaveLength(1);
    if (send === "invite") await acceptOnceInvited();
    await finish();
    everythingOnce(send);
  });
}

test("a tick that meets the last writes of Run now does not end the sequence of the person it just invited", async () => {
  due("invite");
  hooks.beforeRead = (path) => {
    if (path !== "leads/ada") return;
    hooks.beforeRead = undefined;
    // The invite is out and noted on the lead, but not on her place in the campaign.
    invitePending("ada");
    change("leads", "ada", { outreachStatus: "invited" });
    change("campaignEnrollments", "c-ada", { pendingAction: { kind: "connection", stepIndex: 0, startedAt: iso() } });
  };
  await tick();
  expect(hooks.beforeRead).toBeUndefined();
  acceptsInvite("ada");
  await finish();
  expect(texts()).toEqual(["Written 1", "Written 2"]);
});

test("Run now answers a lead who wrote after the last message of the sequence", async () => {
  customer(AI_STEPS);
  lead("ada", "c", { status: "message_sent", currentStepIndex: 5 }, { outreachStatus: "messaged" });
  stores("Tell me more?", "ada", 10 * MINUTE);
  expect(await executeScheduledActionNow("w", "c-ada")).toBe("ai-reply");
  expect(texts()).toEqual(["Answer to: Tell me more?"]);
});

test("Run now sends at night, when the sequence itself waits for the morning", async () => {
  startWorld(MONDAY - 8 * HOUR);
  customer(STEPS, { sendWindow: "business" });
  lead("ada", "c");
  await tick();
  expect(sentTo()).toHaveLength(0);
  expect(await executeScheduledActionNow("w", "c-ada")).toBe("connection");
  expect(sentTo()).toHaveLength(1);
});

test("Run now does not go over the day's invites, and the lead is sent the next day", async () => {
  customer();
  workspace("w", { settings: { dailyInviteLimit: 1 } });
  lead("bob", "c", { nextActionAt: iso(-HOUR) });
  lead("ada", "c");
  await tick();
  advance(10 * MINUTE);
  expect(await executeScheduledActionNow("w", "c-ada")).toBe("invite-limit");
  await run(13 * HOUR);
  expect(linkedin.invites.map(({ to }) => to)).toEqual([memberId("bob")]);
  await run(2 * HOUR);
  expect(sentTo()).toHaveLength(1);
});

// ---- When LinkedIn refuses invites ----

const queue = (count: number, extra: Partial<CampaignEnrollment> = {}) => {
  for (let index = 0; index < count; index += 1) lead(`q${index}x`, "c", { nextActionAt: iso(-index * MINUTE), ...extra });
};
const inviteTries = () => linkedin.calls.filter(({ operation }) => operation === "invite");
const refusesInvites = (type = "errors/cannot_resend_yet", status = 422) => ({ operation }: LinkedInCall) => {
  if (operation === "invite") throw refused(status, type);
};

test("a pause for invites lets one invite through as a try, and ends by itself", async () => {
  customer();
  queue(20);
  await setInviteCooldown("w", "sender", iso(6 * HOUR), 1);
  linkedin.before = refusesInvites();
  await run(6 * HOUR - 2 * MINUTE);
  expect(inviteTries()).toHaveLength(1);
  linkedin.before = undefined;
  await run(HOUR);
  expect(linkedin.invites.length).toBeGreaterThanOrEqual(8);
});

test("a note that could not be written does not use up the one try of a pause", async () => {
  customer(STEPS.map((step) => (step.type === "connect" ? { ...step, includeNote: true, aiNote: true, requireNote: true } : step)));
  queue(3);
  await setInviteCooldown("w", "sender", iso(6 * HOUR), 1);
  const { note } = model;
  model.note = async () => {
    throw new Error("The model is not available.");
  };
  await run(10 * MINUTE);
  expect(inviteTries()).toHaveLength(0);
  model.note = note;
  await run(HOUR);
  expect(linkedin.invites).toHaveLength(3);
});

test("an invite that is called off does not use up the one try of a pause", async () => {
  customer(AI_STEPS);
  lead("bob", "c");
  lead("ada", "c", { nextActionAt: iso(6 * MINUTE) });
  await setInviteCooldown("w", "sender", iso(6 * HOUR), 1);
  const { note } = model;
  model.note = async (input) => {
    model.note = note;
    change("campaignEnrollments", "c-bob", { status: "stopped", lastError: USER_STOPPED_OUTREACH_ERROR });
    return note(input);
  };
  await run(10 * MINUTE);
  expect(linkedin.invites.map(({ to }) => to)).toEqual([memberId("ada")]);
});

test("refused invites pause the account even when its list of sent invites cannot be read", async () => {
  customer();
  queue(20);
  linkedin.before = (call) => {
    refusesInvites()(call);
    if (call.operation === "sent invites") throw refused(500);
  };
  await run(6 * HOUR);
  expect(inviteTries().length).toBeLessThanOrEqual(4);
});

test("an account LinkedIn blocks is left alone and tried now and then, not once for every lead who waits", async () => {
  customer();
  queue(50);
  linkedin.before = () => {
    throw refused(503, "errors/provider_blocked");
  };
  await run(2 * DAY);
  expect(inviteTries().length).toBeGreaterThan(1);
  expect(inviteTries().length).toBeLessThanOrEqual(4);
  linkedin.before = undefined;
  await run(4 * DAY);
  expect(linkedin.invites.length).toBeGreaterThan(20);
});

test("a lead who writes while our message leaves stays a lead who replied", async () => {
  customer(STEPS, { replyHandling: "handoff" });
  acceptedLead("ada");
  linkedin.before = ({ operation }) => {
    if (operation !== "message") return;
    linkedin.before = undefined;
    // Stored by a reply check just now, so no later one brings it up again.
    change("campaignEnrollments", "c-ada", { status: "replied" });
    change("leads", "ada", { outreachStatus: "replied" });
  };
  await tick();
  expect(texts()).toEqual(["First ada"]);
  expect(leadOf("ada").outreachStatus).toBe("replied");
});

test("a message that always fails is tried less and less, also when nights lie between the tries", async () => {
  customer(STEPS, { sendWindow: "business" });
  acceptedLead("ada");
  linkedin.before = ({ operation }) => {
    if (operation === "message") throw refused(422, "errors/odd");
  };
  await run(8 * DAY);
  const hours = linkedin.calls.filter(({ operation }) => operation === "message").map(({ at }) => Math.floor(at / HOUR));
  expect(new Set(hours).size).toBeLessThanOrEqual(10);
});

test("an edit whose new step numbers arrive after the send skips no message", async () => {
  customer();
  acceptedLead("ada");
  const edited: CampaignStep[] = [
    ...STEPS.slice(0, 2),
    { id: "intro", type: "message", messageTemplate: "Intro" },
    { id: "wait-intro", type: "wait", delayMinutes: 60 },
    ...STEPS.slice(2),
  ];
  linkedin.before = ({ operation }) => {
    if (operation !== "message") return;
    linkedin.before = undefined;
    change("campaigns", "c", { steps: edited, updatedAt: iso(1) });
  };
  await tick();
  change("campaignEnrollments", "c-ada", {
    currentStepIndex: remapStepIndex(STEPS, edited, rowOf("c", "ada").currentStepIndex),
  });
  await run(3 * DAY);
  expect(texts()).toEqual(["First ada", "Second ada"]);
});

test("an invite whose answer was lost is not looked up at once: LinkedIn may not show it yet", async () => {
  customer();
  lead("ada", "c");
  linkedin.after = ({ operation }) => {
    if (operation !== "invite") return;
    linkedin.after = undefined;
    throw timedOut();
  };
  await tick();
  change("campaignEnrollments", "c-ada", { nextActionAt: iso() });
  linkedin.calls = [];
  advance(2 * MINUTE);
  await tick();
  expect(linkedin.calls.filter((call) => call.person === memberId("ada") || call.operation === "sent invites")).toEqual([]);
});

test("a lost invite LinkedIn cannot say anything about is tried again after a day", async () => {
  customer();
  lead("ada", "c");
  let lost = false;
  linkedin.before = ({ operation }) => {
    if (operation === "invite" && !lost) {
      lost = true;
      throw timedOut();
    }
    if (lost && operation !== "invite") throw refused(500);
  };
  await run(4 * DAY);
  expect(inviteTries().length).toBeGreaterThan(1);
  expect(inviteTries()[1].at - inviteTries()[0].at).toBeGreaterThanOrEqual(DAY);
});

test("an invite another campaign finishes while this one looks the person up stays the only one", async () => {
  customer();
  account("second", "w");
  campaign("d", "w", { linkedInAccountId: "second", steps: STEPS });
  lead("ada", "c");
  lead("ada", "d", { nextActionAt: iso(DAY) });
  linkedin.before = ({ operation }) => {
    if (operation !== "profile") return;
    linkedin.before = undefined;
    change("campaignEnrollments", "d-ada", { status: "connection_sent", currentStepIndex: 1, connectionSentAt: iso() });
    change("leads", "ada", { outreachStatus: "invited" });
  };
  await tick();
  expect(linkedin.before).toBeUndefined();
  expect(linkedin.invites).toEqual([]);
});

test("a rate limit on a message says nothing about invites", async () => {
  customer();
  acceptedLead("ada");
  queue(10);
  linkedin.before = ({ operation }) => {
    if (operation === "message") throw refused(429, "errors/too_many_requests");
  };
  await run(70 * MINUTE);
  expect(linkedin.invites).toHaveLength(10);
  expect(rowOf("c", "ada").status).toBe("connected");
});

test("a person LinkedIn does not allow another invite to yet is left alone for three weeks", async () => {
  customer();
  lead("ada", "c");
  linkedin.before = refusesInvites();
  await tick();
  const wait = Date.parse(rowOf("c", "ada").nextActionAt) - now();
  expect(wait / DAY).toBeCloseTo(21, 1);
});

test("an invite that waited out a rate limit no longer shows it once it has an ordinary place again", async () => {
  customer();
  queue(3);
  linkedin.before = refusesInvites("errors/too_many_requests", 429);
  await tick();
  const [held] = rows<CampaignEnrollment>("campaignEnrollments").filter((row) => row.lastError);
  expect(held.lastError).toContain("429");
  linkedin.before = undefined;
  // The pause is over and another lead has the first turn.
  setClock(Date.parse(held.nextActionAt));
  lead("bob", "c", { nextActionAt: iso(-DAY) });
  await tick();
  expect(stored<CampaignEnrollment>("campaignEnrollments", held.id)).toMatchObject({ status: "queued" });
  expect(stored<CampaignEnrollment>("campaignEnrollments", held.id)!.lastError).toBeUndefined();
});

test("a connection is invited once at most when the day's profile views are used up", async () => {
  customer();
  lead("ada", "c");
  acceptsInvite("ada");
  seed("usageDays", "account-own_acoaasender-2026-12-28", { accountId: "own_ACoAAsender", day: "2026-12-28", profileViews: 75 });
  linkedin.before = refusesInvites();
  await run(2 * HOUR);
  expect(texts()).toEqual(["First ada"]);
  await finish();
  expect(inviteTries()).toHaveLength(1);
  expect(texts()).toEqual(["First ada", "Second ada"]);
});

// The rate limit is over by the time of the second try.
const rateLimitedOnce = (waited: () => unknown, retryAfterMs?: number) => {
  let tries = 0;
  linkedin.before = async ({ operation }) => {
    if (operation !== "invite" || tries++) return;
    await waited();
    throw refused(429, "errors/too_many_requests", "", retryAfterMs);
  };
};

test("a Stop while an invite waits out LinkedIn's rate limit holds the invite back", async () => {
  customer();
  lead("ada", "c");
  rateLimitedOnce(() => stopLeadOutreach("w", "ada"));
  await finish();
  expect(linkedin.invites).toEqual([]);
  expect(rowOf("c", "ada").pendingAction).toBeUndefined();
});

test("a rate limit of an hour on one account does not hold up the next customer", async () => {
  customer();
  lead("ada", "c", { nextActionAt: iso(-HOUR) });
  workspace("v");
  account("other", "v");
  campaign("d", "v", { linkedInAccountId: "other" });
  lead("bob", "d");
  rateLimitedOnce(() => undefined, HOUR);
  const { setTimeout } = globalThis;
  const waits: number[] = [];
  globalThis.setTimeout = ((run: () => void, ms = 0) => {
    waits.push(ms);
    return setTimeout(run, ms);
  }) as typeof setTimeout;
  try {
    await tick();
  } finally {
    globalThis.setTimeout = setTimeout;
  }
  expect(waits).not.toContain(HOUR);
  expect(linkedin.invites.map(({ to }) => to)).toEqual([memberId("bob")]);
});

test("a look-up that finds nothing does not clear away a newer send whose answer is lost as well", async () => {
  customer();
  acceptedLead("ada", { pendingAction: { kind: "message", stepIndex: 2, startedAt: iso(-HOUR), body: "First ada" } });
  acceptsInvite("ada");
  const newer = { kind: "message" as const, stepIndex: 2, startedAt: iso(-MINUTE), body: "First ada" };
  linkedin.before = ({ operation }) => {
    if (operation !== "find chat") return;
    linkedin.before = undefined;
    // Another tick asked at the same time and sent the message.
    change("campaignEnrollments", "c-ada", { pendingAction: newer });
  };
  await tick();
  expect(rowOf("c", "ada").pendingAction).toEqual(newer);
  expect(texts()).toEqual([]);
});

for (const [where, sender] of [["the same account", "sender"], ["another account", "second"]]) {
  test(`somebody who waits in two campaigns gets one invite and one sequence, also when LinkedIn's answer is lost (${where})`, async () => {
    customer();
    account("second", "w");
    campaign("d", "w", { linkedInAccountId: sender });
    lead("ada", "c", { nextActionAt: iso(-HOUR) }, { groupIds: ["group-a", "group-d"] });
    lead("ada", "d");
    linkedin.after = ({ operation }) => {
      if (operation !== "invite") return;
      linkedin.after = undefined;
      throw timedOut();
    };
    await run(DAY);
    expect(linkedin.invites).toHaveLength(1);
    acceptsInvite("ada");
    await finish();
    expect(linkedin.invites).toHaveLength(1);
    expect(texts()).toEqual(["First ada", "Second ada"]);
  });
}

test("somebody is not kept waiting for ever by a lost invite of a campaign that was paused", async () => {
  customer();
  campaign("d", "w", { linkedInAccountId: "sender", status: "paused" });
  lead("ada", "c", {}, { groupIds: ["group-a", "group-d"] });
  lead("ada", "d", { pendingAction: { kind: "connection", stepIndex: 0, startedAt: iso(-MINUTE) } });
  await run(12 * HOUR);
  expect(linkedin.invites).toHaveLength(0);
  expect(linkedin.calls.filter(({ operation }) => operation === "profile").length).toBeLessThan(5);
  await run(DAY);
  expect(linkedin.invites).toHaveLength(1);
});

test("a message an older version stored but never wrote on the row is not sent again", async () => {
  for (const send of ["written message", "AI reply"] as const) {
    due(send);
    const claim = { kind: send === "AI reply" ? "reply" as const : "message" as const, stepIndex: 2, startedAt: iso(1000) };
    const conversation = stored<Conversation>("conversations", "w-ada");
    const body = send === "AI reply" ? "It does a lot." : "First ada";
    linkedin.messages.push({ account: ownAccountId("sender"), to: memberId("ada"), text: body, at: now() + 2000 });
    seed("conversations", "w-ada", {
      id: "w-ada", workspaceId: "w", leadId: "ada", campaignId: "c", userId: "w", status: "open", createdAt: iso(0), ...conversation, updatedAt: iso(0),
      messages: [...(conversation?.messages ?? []), {
        id: "sent-before", direction: "outbound", outboundSource: "automation", senderName: "Sender", body, createdAt: iso(2000),
      }],
    });
    change("campaignEnrollments", "c-ada", { pendingAction: claim });
    await run(HOUR);
    expect([send, texts()]).toEqual([send, [body]]);
    expect(rowOf("c", "ada")).toMatchObject({ status: send === "AI reply" ? "replied" : "message_sent" });
    expect(rowOf("c", "ada").pendingAction).toBeUndefined();
  }
});

test("a question that comes in right before an answer whose result gets lost is answered too", async () => {
  due("AI reply");
  let asked = false;
  linkedin.before = ({ operation }) => {
    if (operation !== "message" || asked) return;
    asked = true;
    stores("And what does it cost?");
  };
  linkedin.after = ({ operation }) => {
    if (operation !== "message") return;
    linkedin.after = undefined;
    throw timedOut();
  };
  await run(3 * HOUR);
  expect(texts()).toEqual(["Answer to: Tell me more?", "Answer to: And what does it cost?"]);
});

test("rows without a creation date do not stop everybody's sending", async () => {
  customer();
  for (const id of ["ada", "bob"]) {
    lead(id, "c", { nextActionAt: iso(-HOUR) });
    change("campaignEnrollments", `c-${id}`, { createdAt: undefined });
  }
  await run(20 * MINUTE);
  expect(linkedin.invites).toHaveLength(2);
});

// ---- Order, pace and limits ----

test("an answer goes before a follow-up and a follow-up before an invite, five minutes apart", async () => {
  customer();
  lead("cy", "c", { nextActionAt: iso(-3 * HOUR) });
  acceptedLead("bob", { nextActionAt: iso(-2 * HOUR) });
  lead("ada", "c", { status: "message_sent", currentStepIndex: 5 }, { outreachStatus: "messaged" });
  stores("Tell me more?");
  await run(20 * MINUTE);
  const sent = linkedin.calls.filter(({ operation }) => operation === "invite" || operation === "message");
  expect(sent.map(({ person }) => person)).toEqual(["ada", "bob", "cy"].map(memberId));
  for (const [index, { at }] of sent.slice(1).entries()) {
    expect(at - sent[index].at).toBeGreaterThanOrEqual(5 * MINUTE);
  }
});

test("a follow-up goes before an invite that has been due for longer", async () => {
  customer();
  lead("cy", "c", { nextActionAt: iso(-3 * HOUR) });
  acceptedLead("bob", { nextActionAt: iso(-2 * HOUR) });
  await run(10 * MINUTE);
  const sent = linkedin.calls.filter(({ operation }) => operation === "invite" || operation === "message");
  expect(sent.map(({ person }) => person)).toEqual(["bob", "cy"].map(memberId));
});

test("a lead whose turn was refused goes next, not behind everyone who is planned already", async () => {
  customer();
  for (let index = 0; index < 100; index += 1) lead(`p${index}x`, "c", { nextActionAt: iso((index + 1) * 6 * MINUTE) });
  lead("bob", "c", { nextActionAt: iso(-HOUR) });
  lead("ada", "c", { nextActionAt: iso(-MINUTE) });
  await run(14 * MINUTE);
  expect(linkedin.invites.slice(0, 2).map(({ to }) => to)).toEqual([memberId("bob"), memberId("ada")]);
});

// Across the end of a year, and across the night the clocks go forward.
for (const [zone, start] of [["America/New_York", "2026-12-28T10:00:00Z"], ["Europe/London", "2027-03-26T10:00:00Z"]]) {
  test(`every day of the customer brings exactly the invites and messages they allow (${zone})`, async () => {
    startWorld(Date.parse(start));
    customer();
    workspace("w", { timezone: zone, settings: { dailyInviteLimit: 15, dailyMessageLimit: 10 } });
    for (let index = 0; index < 75; index += 1) lead(`i${index}x`, "c");
    for (let index = 0; index < 45; index += 1) acceptedLead(`m${index}x`);
    for (const end = now() + 4 * DAY; now() < end; advance(6 * MINUTE)) await tick();
    const perDay = (sent: { at: number }[]) => {
      const days: Record<string, number> = {};
      for (const { at } of sent) {
        const { year, month, day } = zonedParts(zone, at);
        const key = `${year}-${month}-${day}`;
        days[key] = (days[key] ?? 0) + 1;
      }
      // The last day is not over yet.
      return Object.values(days).slice(0, 4);
    };
    expect(perDay(linkedin.invites)).toEqual([15, 15, 15, 15]);
    expect(perDay(linkedin.messages)).toEqual([10, 10, 10, 10]);
  });
}

test("a sequence that starts with a message goes to connections only, without looking at the others all the time", async () => {
  customer(STEPS.slice(2));
  lead("ada", "c");
  acceptsInvite("ada");
  for (let index = 0; index < 10; index += 1) lead(`p${index}x`, "c");
  await run(2 * DAY);
  expect(linkedin.messages.map(({ to }) => to)).toEqual([memberId("ada"), memberId("ada")]);
  expect(linkedin.calls.filter(({ operation }) => operation === "profile").length).toBeLessThanOrEqual(15);
});

test("people an older version parked before their first message are looked up once, and invited ones wait for their acceptance", async () => {
  const parked = { status: "error" as const, lastError: "Connection must be accepted before sending campaign messages." };
  customer(STEPS.slice(2));
  lead("ada", "c", parked);
  acceptsInvite("ada");
  lead("bob", "c", parked);
  campaign("invited", "w", { linkedInAccountId: "sender", steps: STEPS });
  lead("cy", "invited", { ...parked, currentStepIndex: 2, connectionSentAt: iso(-9 * DAY) }, { outreachStatus: "invited" });
  acceptsInvite("cy");
  await run(4 * DAY);
  expect([texts("ada"), texts("bob"), texts("cy")]).toEqual([["First ada", "Second ada"], [], ["First cy", "Second cy"]]);
  const looks = linkedin.calls.filter(({ operation, person }) => operation === "profile" && person === memberId("bob"));
  expect(looks).toHaveLength(1);
});

// ---- Pauses ----

test("a lead who went on after a pause is not pulled forward by the next one", async () => {
  customer();
  lead("ada", "c", { status: "message_sent", currentStepIndex: 3, pausedDeferredAt: iso(-DAY) }, { sourceAgentId: "a", outreachStatus: "messaged" });
  await tick();
  const planned = rowOf("c", "ada").nextActionAt;
  expect(Date.parse(planned) - now()).toBeGreaterThanOrEqual(DAY);
  change("agents", "a", { status: "paused" });
  await resumeAgent("w", "a");
  expect(rowOf("c", "ada").nextActionAt).toBe(planned);
});

test("a campaign that is resumed while the tick still knows it as paused does not wait for a day", async () => {
  customer();
  change("campaigns", "c", { status: "paused" });
  lead("ada", "c");
  campaign("running", "w");
  lead("bob", "running", { nextActionAt: iso(-HOUR) });
  linkedin.before = async ({ person }) => {
    if (person !== memberId("bob")) return;
    linkedin.before = undefined;
    await resumeCampaign("w", "c");
  };
  await run(20 * MINUTE);
  expect(sentTo()).toHaveLength(1);
});

test("a dry run changes nothing, also when a read fails", async () => {
  // The account is looked up, so that this read can fail.
  customer(STEPS, { linkedInAccountId: "" });
  lead("ada", "c");
  acceptedLead("bob");
  const before = JSON.stringify([rows("campaignEnrollments"), rows("leads"), rows("usageDays"), rows("actionSpacing")]);
  await runAutomationTick({ scheduled: true, dryRun: true });
  advance(10 * MINUTE);
  hooks.afterQuery = (collection) => {
    if (collection === "linkedinAccounts") throw new Error("14 UNAVAILABLE");
  };
  await runAutomationTick({ scheduled: true, dryRun: true });
  expect(JSON.stringify([rows("campaignEnrollments"), rows("leads"), rows("usageDays"), rows("actionSpacing")])).toBe(before);
  expect([linkedin.calls, events, emails]).toEqual([[], [], []]);
});

// Someone with a second Omentir login, or a teammate who connects the same
// LinkedIn to their own. LinkedIn sees one person sending twice their limit.
test("one LinkedIn account under two logins keeps one daily limit and one gap between sends", async () => {
  startWorld(Date.parse("2026-12-28T00:00:00Z"));
  for (const login of ["one", "two"]) {
    workspace(login, { settings: { dailyInviteLimit: 6, dailyMessageLimit: 6 } });
    account(`row-${login}`, login, { accountId: ownAccountId("sender") });
    campaign(`c-${login}`, login, { linkedInAccountId: `row-${login}`, steps: STEPS });
    for (let index = 0; index < 8; index += 1) {
      lead(`${login}p${index}x`, `c-${login}`, { nextActionAt: iso(index * 6 * MINUTE) });
    }
  }
  await run(20 * HOUR);
  const sentAt = linkedin.invites.map(({ at }) => at).sort((a, b) => a - b);
  expect(sentAt).toHaveLength(6);
  expect(Math.min(...sentAt.slice(1).map((at, index) => at - sentAt[index]))).toBeGreaterThanOrEqual(5 * MINUTE);

  // The next day has a full allowance again, for both together.
  await run(24 * HOUR);
  expect(linkedin.invites).toHaveLength(12);
});

test("one LinkedIn account cannot spend its last invite twice when the two local dates differ", async () => {
  const { consumeDailyQuota, hasDailyQuotaRemaining } = await import("./data");
  startWorld(Date.parse("2026-12-28T02:00:00Z"));
  for (const [id, timezone] of [["east", "UTC"], ["west", "America/New_York"]]) {
    workspace(id, { timezone, settings: { dailyInviteLimit: 1 } });
    account(`row-${id}`, id, { accountId: ownAccountId("one") });
  }
  expect(await consumeDailyQuota("east", "invites", 1, "UTC", "row-east")).toBe(true);
  advance(10 * MINUTE);
  expect(await hasDailyQuotaRemaining("west", "invites", 1, "America/New_York", "row-west")).toBe(false);
});

for (const moment of ["before", "after"] as const) {
  test(`a timeout ${moment} delivery cannot spend the last message twice or lose its place`, async () => {
    due("written message");
    workspace("w", { settings: { dailyMessageLimit: 1 } });
    answerIsLost("written message", moment);
    await tick();
    expect(counted("messages")).toBe(1);
    acceptedLead("grace");
    await run(HOUR);
    expect(linkedin.messages).toHaveLength(1);
    expect(counted("messages")).toBe(1);
  });
}
