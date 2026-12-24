import { expect, mock, test } from "bun:test";
import type { Campaign, CampaignEnrollment, ConversationMessage, Lead, ReplyIntent } from "./types";
import type { BackfeedState } from "./backfeed";
import type { OutreachEvent } from "./outreach-events";

mock.module("server-only", () => ({}));
let state: Partial<BackfeedState> | undefined;
const read = mock(async () => ({ data: () => state }));
mock.module("./firebase", () => ({ getDb: () => ({
  collection: () => ({ doc: () => ({ get: read }) }),
}) }));
const { buildOutreachEvent, outreachEnrollmentKey } = await import("./outreach-events");
const { learnMessagePreferences, messagePreferenceForStep } = await import("./backfeed-messages");

const DAY = 86_400_000;
const now = Date.parse("2026-10-20T12:00:00Z");
const iso = (t: number) => new Date(t).toISOString();
const workspaceId = "workspace";
const campaign = {
  workspaceId, id: "campaign", draftRevision: "revision1", messageTone: "direct", sendWindow: "business",
  steps: [
    { type: "message", id: "first", messageTemplate: "" },
    { type: "wait", id: "wait", delayMinutes: 1440 },
    { type: "message", id: "second", messageTemplate: "" },
  ],
} as Campaign;

function example(id: string, short: boolean, intent?: ReplyIntent, step = 2) {
  const sent = now - 10 * DAY + (short ? 1 : -2) * 3_600_000;
  const lead = { id, workspaceId, name: "Sam", location: "London, United Kingdom" } as Lead;
  const enrollment = { id, leadId: id, campaignId: campaign.id, currentStepIndex: step } as CampaignEnrollment;
  const base = { workspaceId, leadId: id, accountId: "sender" };
  const previous = step ? [{ id: "first", createdAt: iso(sent - DAY), direction: "outbound" } as ConversationMessage] : [];
  const body = short ? "A short question?" : "Longer statement. ".repeat(15);
  const { event } = buildOutreachEvent({
    ...base, lead, campaign, enrollment, kind: "outbound", source: "sequence_ai",
    at: iso(sent), messageId: "send", body, previous,
  });
  if (!intent) return [event];
  const reply = { ...base, at: iso(sent + 60000), messageId: "reply" };
  return [event, buildOutreachEvent({
    ...reply, kind: "inbound",
    previous: [...previous, { id: "send", createdAt: iso(sent), direction: "outbound" } as ConversationMessage],
  }).event, buildOutreachEvent({ ...reply, kind: "classified", intent, confidence: 0.9 }).event];
}

function history(step = 2) {
  return Array.from({ length: 60 }, (_, i) =>
    example(String(i), i < 30, i < 8 ? "hot" : i < 12 ? "meeting_booked" : undefined, step)).flat();
}
const learn = (events: OutreachEvent[]) => learnMessagePreferences(workspaceId, events, now);

test("learns local time and copy from strong interest and bookings, without retaining any messages", () => {
  const result = learn(history().reverse());
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({ short: true, question: true, hour: 12 });
  expect(JSON.stringify(result)).not.toContain("A short question?");
  expect(JSON.stringify(result)).not.toContain("direct");
  // An opener has a required question and the user's post-acceptance delay.
  const opener = learn(history(0))[0];
  expect(opener.short).toBe(true);
  expect(opener.question).toBeUndefined();
  expect(opener.hour).toBeUndefined();
});

test("templates can teach timing but never change copy or borrow evidence across A/B versions", () => {
  const events = history().map((event) => event.kind === "outbound"
    ? { ...event, source: "sequence_template" as const, variant: "A" as const } : event);
  const preference = learn(events)[0];
  expect(preference.hour).toBe(12);
  expect(preference.short).toBeUndefined();
  expect(preference.question).toBeUndefined();
  for (const event of events) if (event.words && event.words > 25) event.variant = "B";
  expect(learn(events)).toEqual([]);
});

test("strong interest must beat a real alternative, with one mature observation per lead", () => {
  const events = history();
  const tooSmall = Array.from({ length: 19 }, (_, i) => example(String(i), true, "hot")).flat();
  expect(learn([...tooSmall, ...tooSmall, ...events.filter((e) => (e.words ?? 0) > 25)])).toEqual([]);
  for (const patch of [
    { workspaceId: "other" }, { step: 4 }, { revisionKey: "other" }, { senderKey: "other" }, { toneKey: "other" },
    { source: "sequence_edited" }, { source: "ai_reply" }, { source: "inbox" }, { priorReplies: 1 },
    { historical: true }, { ambiguousCampaign: true }, { runNow: true }, { at: iso(now - 5 * DAY) },
    { at: iso(now - 91 * DAY) },
  ] satisfies Partial<OutreachEvent>[]) {
    expect(learn(events.map((e) => (e.words ?? 0) > 25 ? { ...e, ...patch } : e))).toEqual([]);
  }
});

test("late, unclassified, wrong-sender and misattributed replies cannot justify a preference", () => {
  for (const patch of [
    { at: iso(now - DAY) }, { senderKey: "other" }, { previousOutboundKey: "other" },
  ]) {
    expect(learn(history().map((e) => e.kind === "inbound" ? { ...e, ...patch } : e))).toEqual([]);
  }
  expect(learn(history().filter((e) => e.kind !== "classified"))).toEqual([]);
  const unknown = Array.from({ length: 15 }, (_, i) => example("u" + i, false, "warm")).flat();
  expect(learn([...history(), ...unknown.filter((e) => e.kind !== "classified")])).toEqual([]);
});

test("more replies cannot win at the expense of negative replies or inferred bookings", () => {
  const refusals = Array.from({ length: 15 }, (_, i) => example("n" + i, true, "negative")).flat();
  expect(learn([...history(), ...refusals])).toEqual([]);
  const bookings = Array.from({ length: 80 }, (_, i) =>
    example(String(i), i < 40, i < 28 ? "hot" : i >= 70 ? "meeting_booked" : undefined)).flat();
  expect(learn(bookings)).toEqual([]);
});

test("a worse outcome in the changed half stops that preference even if the old signal returns", () => {
  const previous = learn(history());
  const events = Array.from({ length: 120 }, (_, i) => {
    const id = String(i);
    const changed = parseInt(outreachEnrollmentKey(workspaceId, id)[0], 16) >= 8;
    return example(id, !changed, changed ? "negative" : "hot");
  }).flat();
  previous[0].since = iso(now - 12 * DAY);
  const stopped = learnMessagePreferences(workspaceId, events, now, previous);
  expect(stopped).toEqual([{ key: previous[0].key, since: previous[0].since, stopped: true }]);
  expect(learnMessagePreferences(workspaceId, history(), now, stopped)).toEqual(stopped);
});

test("only a fresh preference for this step and sender can guide a new draft, independently of invite proof", async () => {
  const messagePreferences = learn(history());
  const current = { workspaceId, mode: "watching" as const, lastRunAt: iso(Date.now()), messagePreferences };
  state = current;
  const preference = (id: string, enabled = true) => messagePreferenceForStep(enabled, campaign, { id }, 2, "sender");
  const ids = Array.from({ length: 100 }, (_, i) => String(i));
  read.mockClear();
  for (const id of ids) expect(await preference(id, false)).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  const changed: string[] = [];
  for (const id of ids) if (await preference(id)) changed.push(id);
  expect(changed.length).toBeGreaterThan(25);
  expect(changed.length).toBeLessThan(75);
  const id = changed[0];
  expect(await preference(id)).toEqual(messagePreferences[0]);
  expect(await messagePreferenceForStep(true, campaign, { id, messageEdits: { second: "My words" } }, 2, "sender")).toBeUndefined();
  expect(await messagePreferenceForStep(true, campaign, { id }, 0, "sender")).toBeUndefined();
  expect(await messagePreferenceForStep(true, campaign, { id }, 2, "other")).toBeUndefined();
  expect(await messagePreferenceForStep(true, { ...campaign, draftRevision: "v2" }, { id }, 2, "sender")).toBeUndefined();
  for (const patch of [
    { mode: "off" }, { mode: "paused" }, { workspaceId: "other" }, { messageError: "incomplete" },
    { lastError: "failed" }, { lastRunAt: iso(Date.now() - 2 * DAY) },
    { messagePreferences: [{ ...messagePreferences[0], stopped: true }] },
  ] satisfies Partial<BackfeedState>[]) {
    state = { ...current, ...patch };
    expect(await preference(id)).toBeUndefined();
  }
});
