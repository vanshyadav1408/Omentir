import { expect, mock, setSystemTime, spyOn, test } from "bun:test";
import type { Agent, Campaign, CampaignEnrollment, Conversation, ConversationMessage, Lead } from "./types";
import type { OutreachInput } from "./outreach-events";

mock.module("server-only", () => ({}));
const create = mock<(event: unknown) => Promise<void>>(async () => {});
const doc = mock<(id: string) => { create: typeof create }>(() => ({ create }));
let used = 0;
mock.module("./firebase", () => ({ getDb: () => ({
  collection: (name: string) => name === "automationLocks" ? { doc: (id: string) => id } : { doc },
  runTransaction: async (fn: (tx: unknown) => Promise<number>) => fn({
    get: async () => ({ data: () => ({ used }) }),
    set: () => {},
  }),
}) }));
const { buildOutreachEvent, recordOutreach } = await import("./outreach-events");
const { summarizeOutreach } = await import("./stats/backfeed");
const { historicalOutreach } = await import("../../../scripts/backfill-outreach-events");

const day = 86400000;
const start = Date.parse("2026-10-01T04:00:00.000Z");
const date = (offset: number) => new Date(start + offset * day);
const at = (offset: number) => date(offset).toISOString();
const lead = {
  workspaceId: "workspace-1", id: "workspace-1-linkedin-com-in-alex", name: "Alex Fake", title: "VP of Sales",
  location: "Bengaluru, India", company: "Acme", fitScore: 81, signalType: "post_comment",
  signalObservedAt: at(-1), signalText: "confidential", sourceAgentId: "secret-agent", createdAt: at(-2),
  intent: { evidence: "secret evidence", score: 75, confidence: 100, strength: 75, freshness: 85, authority: 50 },
} as Lead;
const base = { workspaceId: lead.workspaceId, leadId: lead.id, lead };
const enrollment = {
  id: "campaign-" + lead.id, workspaceId: lead.workspaceId, leadId: lead.id, status: "queued",
  campaignId: "campaign", nextActionAt: at(0), currentStepIndex: 0, createdAt: at(-1),
} as CampaignEnrollment;
const campaign = {
  id: "campaign", updatedAt: at(-2), messageTone: "confidential tone", bookingLink: "https://secret",
  steps: [{ type: "message", id: "message", messageTemplate: "sensitive", variantTemplate: "other copy" }],
} as Campaign;
const send = (id: string, offset: number): ConversationMessage => ({
  id, createdAt: at(offset), direction: "outbound", body: "Alex, a call about Acme?", senderName: "Sam",
});
const event = (kind: OutreachInput["kind"], offset: number, extra: Partial<OutreachInput> = {}) =>
  buildOutreachEvent({ ...base, at: at(offset), kind, ...extra }).event;

test("the stored projection keeps job, country, local time and actual copy features without the raw material", () => {
  const { event: result, id } = buildOutreachEvent({
    ...base, kind: "outbound", at: at(0), enrollment, campaign, variant: "B",
    messageId: "secret-message-id", accountId: "secret-sender", source: "sequence_template",
    body: "Alex, a demo for Acme? $29 https://secret", ownerRequest: "Call Alex Fake",
  });
  expect(result).toMatchObject({
    role: "Sales", seniority: "VP, head or director", country: "india", localHour: 9, localDay: 4,
    signal: "post_comment", signalAgeSec: 86400, intentScore: 75, variant: "B", mentionsPrice: true,
    mentionsCompany: true, mentionsFirstName: true, mentionsMeeting: true, links: 1, questions: 1,
  });
  expect(id).toHaveLength(64);
  expect(result.templateKey).toHaveLength(64);
  for (const raw of ["secret", lead.name, "Alex", "Acme", lead.title, "Bengaluru", lead.id, "confidential", "other copy", "https://"]) {
    expect(JSON.stringify(result)).not.toContain(raw);
  }
  expect(Object.values(result)).not.toContain(undefined);
});

test("only new copy starts a new version, because saving an agent moves updatedAt and would restart what Backfeed learned", () => {
  const version = (patch: Partial<Campaign>) =>
    event("outbound", 0, { messageId: "m", campaign: { ...campaign, ...patch } }).revisionKey;
  expect(version({ name: "Renamed", updatedAt: at(5) })).toBe(version({}));
  expect(version({ draftRevision: "new copy" })).not.toBe(version({}));
  expect(version({ draftRevision: "new copy", updatedAt: at(5) })).toBe(version({ draftRevision: "new copy" }));
});

test("unknown geography stays unknown and the CSV import placeholder cannot masquerade as perfect fit", () => {
  expect(event("discovered", 0, {
    lead: { ...lead, fitScore: 100, leadReason: "Imported by the user from CSV", location: "" },
  })).toMatchObject({ country: null, localDay: null, localHour: null, signal: "csv", fit: null });
});

test("replays share keys, but another workspace, a different turn and a new due slot stay independent", () => {
  const first: OutreachInput = { ...base, kind: "inbound", messageId: "m", at: at(1) };
  const original = buildOutreachEvent(first);
  expect(buildOutreachEvent({ ...first, historical: true, at: at(2) }).id).toBe(original.id);
  expect(buildOutreachEvent({ ...first, messageId: "m2" }).id).not.toBe(original.id);
  const other = buildOutreachEvent({ ...first, workspaceId: "workspace-2" });
  expect(other.event.leadKey).not.toBe(original.event.leadKey);
  expect(other.event.messageKey).not.toBe(original.event.messageKey);
  expect(other.event.role).toBeUndefined();
  const decision: OutreachInput = { ...base, enrollment, kind: "decision", result: "invite-limit" };
  expect(buildOutreachEvent(decision).id).not.toBe(buildOutreachEvent({
    ...decision, enrollment: { ...enrollment, nextActionAt: at(1) },
  }).id);
});

test("a delayed sync uses the provider time, never a later follow-up, and counts split answers once", () => {
  const previous = [send("original", 0), send("follow-up", 3)];
  const first = event("inbound", 4, { messageId: "reply1", previous, providerCreatedAt: at(1) });
  expect(first).toMatchObject({ at: at(1), syncLagSec: 3 * 86400, priorSends: 1, secondsAfterOutbound: 86400 });
  const data = summarizeOutreach([
    event("outbound", 0, { messageId: "original", body: "Hi?" }),
    event("outbound", 3, { messageId: "follow-up", body: "Following up" }),
    first, event("inbound", 4, { messageId: "reply2", previous, providerCreatedAt: at(2) }),
    event("classified", 4, { messageId: "reply1", intent: "hot", confidence: 0.9 }),
    event("classified", 4, { messageId: "reply2", intent: "meeting_booked", confidence: 0.8 }),
    event("inbound", 5, { messageId: "other", previous, accountId: "else", workspaceId: "other" }),
  ], { from: date(0), to: date(4) }, date(12).getTime());
  const questions = data.breakdowns.find((b) => b.dimension === "Questions")!.rows;
  expect(questions.find((r) => r.label === "1")).toMatchObject({ sent: 1, replied: 1, interested: 1, bookings: 1 });
  expect(questions.find((r) => r.label === "0")).toMatchObject({ sent: 1, replied: 0 });
  expect(data.stages.find((s) => s.label === "Message to reply")).toMatchObject({ converted: 1, medianHours: 24 });
  expect(JSON.stringify(data)).not.toContain(lead.workspaceId);
});

test("later native LinkedIn messages take precedence over the older campaign transcript", () => {
  const data = summarizeOutreach([
    event("outbound", 0, { messageId: "sequence", source: "sequence_ai" }),
    event("outbound", 1, { messageId: "phone", source: "linkedin" }),
    event("inbound", 2, { messageId: "reply", previous: [send("sequence", 0)] }),
    event("classified", 2, { messageId: "reply", intent: "hot", confidence: 0.6 }),
  ], { from: date(0), to: date(3) }, date(10).getTime());
  const source = data.breakdowns.find((b) => b.dimension === "Message source")!.rows;
  expect(source.find((r) => r.label === "linkedin")).toMatchObject({ replied: 1, interested: 0 });
  expect(source.find((r) => r.label === "sequence_ai")?.replied).toBe(0);
});

test("only mature windows enter rates, and acceptances must belong to the same enrollment", () => {
  const items = [
    event("discovered", 0, { agent: { mode: "signals", leadsOnly: true } as Agent }),
    event("invite", 0, { enrollment, accountId: "invites" }), event("accepted", 2, { enrollment: { ...enrollment, id: "other" } }),
    event("accepted", 21, { enrollment }), event("outbound", 22, { enrollment, messageId: "late" }),
    event("outbound", 1, { messageId: "early", accountId: "one" }),
    event("inbound", 3, { messageId: "wrong-account", previous: [send("early", 1)], accountId: "two" }),
    event("inbound", 10, { messageId: "too-late", previous: [send("early", 1)], accountId: "one" }),
  ];
  const { stages, activity } = summarizeOutreach(items, { from: date(0), to: date(23) }, date(24).getTime());
  expect(stages[0].total).toBe(0);
  expect(stages.find((s) => s.label === "Invite accepted")).toMatchObject({ eligible: 1, converted: 1, medianHours: 504 });
  expect(stages.find((s) => s.label === "Message to reply")).toMatchObject({ total: 2, eligible: 1, converted: 0 });
  expect(activity.sent).toBe(2);
  expect(activity.contacted).toBe(1);
});

test("backfill preserves known turns, excludes invented acceptance dates and never relabels earlier replies", () => {
  const conversation: Conversation = {
    id: "thread", userId: "owner", status: "open", createdAt: at(1), updatedAt: at(3.1),
    ...base, messages: [send("first", 1), { ...send("answer", 2), direction: "inbound" },
      { ...send("second", 3), direction: "inbound" }],
    replyIntent: "negative", replyIntentAt: at(3.1),
  };
  const history = historicalOutreach(lead, [{ ...enrollment, connectionSentAt: at(0) }], conversation);
  expect(history.filter(({ event }) => event.kind === "classified")).toHaveLength(1);
  expect(history.find(({ event }) => event.kind === "classified")?.event.messageKey)
    .toBe(event("inbound", 3, { messageId: "second" }).messageKey);
  expect(history.every(({ event }) => event.historical)).toBe(true);
  expect(history.find(({ event }) => event.kind === "outbound")!.id).toBe(buildOutreachEvent({
    ...base, kind: "outbound", messageId: "first", at: at(1), source: "sequence_ai",
  }).id);
  expect(historicalOutreach(lead, [], { ...conversation, replyIntentAt: at(2.5) })
    .some(({ event }) => event.kind === "classified")).toBe(false);
  const summary = summarizeOutreach(history.map((item) => item.event), { from: date(-2), to: date(4) }, date(40).getTime());
  expect(summary.activity).toMatchObject({ classified: 1, replies: 2, accepted: 0, invites: 1 });
  expect(summary.stages.find((s) => s.label === "Invite accepted")?.eligible).toBe(0);
});

test("analytics write failures are visible but cannot retry a successful provider send", async () => {
  const emulator = process.env.FIRESTORE_EMULATOR_HOST;
  const local = process.env.RUN_LOCALLY;
  process.env.FIRESTORE_EMULATOR_HOST = "mock";
  process.env.RUN_LOCALLY = "false";
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    create.mockRejectedValueOnce(Object.assign(new Error("private error detail"), { code: 13 }));
    await recordOutreach({ ...base, kind: "outbound", messageId: "provider-message", body: "private copy" });
    expect(create).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
    create.mockRejectedValueOnce({ code: 6 });
    await recordOutreach({ ...base, kind: "outbound", messageId: "provider-message" });
    expect(doc.mock.calls[0]).toEqual(doc.mock.calls[1]);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
    if (emulator === undefined) delete process.env.FIRESTORE_EMULATOR_HOST;
    else process.env.FIRESTORE_EMULATOR_HOST = emulator;
    if (local === undefined) delete process.env.RUN_LOCALLY;
    else process.env.RUN_LOCALLY = local;
  }
});

test("an exhausted monthly allowance skips both single and batch writes without failing outreach", async () => {
  const emulator = process.env.FIRESTORE_EMULATOR_HOST;
  const local = process.env.RUN_LOCALLY;
  process.env.FIRESTORE_EMULATOR_HOST = "mock";
  process.env.RUN_LOCALLY = "false";
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const previous = doc.mock.calls.length;
  try {
    setSystemTime(new Date("2030-01-01"));
    used = 200_000;
    await recordOutreach({ ...base, kind: "invite" });
    await recordOutreach([{ ...base, kind: "enrolled" }]);
    expect(doc.mock.calls.length).toBe(previous);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).toContain("Monthly event limit");
    setSystemTime(new Date("2030-02-01"));
    used = 0;
    await recordOutreach({ ...base, kind: "invite" });
    expect(doc.mock.calls.length).toBe(previous + 1);
  } finally {
    used = 0;
    setSystemTime();
    warn.mockRestore();
    if (emulator === undefined) delete process.env.FIRESTORE_EMULATOR_HOST;
    else process.env.FIRESTORE_EMULATOR_HOST = emulator;
    if (local === undefined) delete process.env.RUN_LOCALLY;
    else process.env.RUN_LOCALLY = local;
  }
});

test("a held invite that is retried for weeks is recorded once per reason, so it cannot use up the shared allowance", async () => {
  const emulator = process.env.FIRESTORE_EMULATOR_HOST;
  const local = process.env.RUN_LOCALLY;
  process.env.FIRESTORE_EMULATOR_HOST = "mock";
  process.env.RUN_LOCALLY = "false";
  const before = create.mock.calls.length;
  const written = () => create.mock.calls.length - before;
  // Each retry has a new planned time, so each one would be a new event.
  const hold = (hour: number, extra: Partial<OutreachInput> = {}) => recordOutreach({
    ...base, kind: "decision", result: "invite-limit",
    enrollment: { ...enrollment, id: "held", nextActionAt: at(hour / 24) }, ...extra,
  });
  try {
    for (let hour = 0; hour < 48; hour += 1) await hold(hour);
    expect(written()).toBe(1);
    // The report shows the latest reason, so a change is kept, and so is a return.
    await hold(48, { result: "invite-spaced" });
    await hold(49);
    expect(written()).toBe(3);
    // Another lead, and a person pressing Run now, are not repeats.
    await hold(50, { enrollment: { ...enrollment, id: "other-held" } });
    await hold(51, { runNow: true });
    expect(written()).toBe(5);
    // A write that failed is tried again. A duplicate is already stored.
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    create.mockRejectedValueOnce({ code: 13 });
    await hold(52, { result: "wait" });
    create.mockRejectedValueOnce({ code: 6 });
    await hold(53, { result: "wait" });
    await hold(54, { result: "wait" });
    warn.mockRestore();
    expect(written()).toBe(7);
  } finally {
    if (emulator === undefined) delete process.env.FIRESTORE_EMULATOR_HOST;
    else process.env.FIRESTORE_EMULATOR_HOST = emulator;
    if (local === undefined) delete process.env.RUN_LOCALLY;
    else process.env.RUN_LOCALLY = local;
  }
});

test("a stalled acceptance uses its own latest decision and no conversation gets credit before outreach", () => {
  const report = summarizeOutreach([
    event("enrolled", 0, { enrollment }),
    event("inbound", 1, { messageId: "before", enrollment }),
    event("classified", 1, { messageId: "before", intent: "hot", confidence: 1 }),
    event("invite", 2, { enrollment }),
    event("accepted", 3, { enrollment }),
    event("decision", 3.5, { enrollment, result: "wait" }),
    event("decision", 4, { enrollment, result: "message-limit" }),
    event("decision", 5, { enrollment: { ...enrollment, id: "other" }, result: "missing-account" }),
    event("outbound", 11, { enrollment, messageId: "late" }),
    event("inbound", 12, { enrollment, messageId: "booking", previous: [send("late", 11)] }),
    event("classified", 12, { messageId: "booking", intent: "meeting_booked", confidence: 0.75 }),
  ], { from: date(0), to: date(4) }, date(24).getTime());
  expect(report.stalled).toEqual([{ label: "message-limit", count: 1 }]);
  expect(report.stages.find((s) => s.label === "First contact to strong interest")).toMatchObject({ total: 1, converted: 0 });
  expect(report.stages.find((s) => s.label === "First contact to inferred booking")).toMatchObject({ total: 1, converted: 1 });
  expect(report.activity.inferredBookings).toBe(0);
});

test("the headline rates start at the first contact, or a long queue would hide every booking", () => {
  const booked = (invited: number, from = 0) => {
    const sent = { ...enrollment, connectionSentAt: at(invited) };
    return summarizeOutreach([
      event("enrolled", 0, { enrollment }),
      event("invite", invited, { enrollment }),
      event("accepted", invited + 1, { enrollment }),
      event("outbound", invited + 1, { enrollment: sent, messageId: "first", previous: [] }),
      event("inbound", invited + 2, { enrollment: sent, messageId: "yes", previous: [send("first", invited + 1)] }),
      event("classified", invited + 2, { messageId: "yes", intent: "meeting_booked", confidence: 0.9 }),
    ].filter((e) => e.at >= at(from)), { from: date(from), to: date(80) }, date(90).getTime())
      .stages.find((s) => s.label === "First contact to inferred booking");
  };
  expect(booked(1)).toMatchObject({ total: 1, converted: 1 });
  expect(booked(41)).toMatchObject({ total: 1, converted: 1 });
  // The report starts between the invite and the first message. That message
  // is not the first contact, and its lead belongs to the earlier period.
  expect(booked(41, 41.5)).toMatchObject({ total: 0 });
});

test("an invite counts as accepted when a message proves it, or the last check finds it just after day 21", () => {
  const invite = event("invite", 0, { enrollment, accountId: "sender" });
  const converted = (...later: ReturnType<typeof event>[]) =>
    summarizeOutreach([invite, ...later], { from: date(-1), to: date(1) }, date(30).getTime())
      .stages.find((s) => s.label === "Invite accepted")!.converted;
  expect(converted()).toBe(0);
  expect(converted(event("accepted", 21.01, { enrollment }))).toBe(1);
  // Answered, or written to by the owner, before the check for acceptances.
  expect(converted(event("inbound", 0.1, { messageId: "hi", accountId: "sender", previous: [] }))).toBe(1);
  expect(converted(event("outbound", 1, { messageId: "phone", source: "linkedin", accountId: "sender" }))).toBe(1);
  expect(converted(event("decision", 1, { enrollment, result: "owner-takeover" }))).toBe(1);
  // None of these says anything about this invite.
  expect(converted(event("inbound", 0.1, { messageId: "hi", accountId: "colleague", previous: [] }))).toBe(0);
  expect(converted(event("decision", 1, { enrollment, result: "user-stopped" }))).toBe(0);
  expect(converted(event("accepted", 2, { enrollment: { ...enrollment, id: "other" } }))).toBe(0);
});

test("an import cannot make lead finding look worse: it does not know which agents only collect leads", () => {
  const found = (historical: boolean) => summarizeOutreach(
    [event("discovered", 0, { historical })], { from: date(-1), to: date(1) }, date(30).getTime(),
  ).stages[0];
  expect(found(false)).toMatchObject({ label: "Found to enrolled", total: 1 });
  expect(found(true)).toMatchObject({ total: 0 });
});
