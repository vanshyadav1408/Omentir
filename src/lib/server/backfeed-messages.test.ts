import { beforeEach, expect, mock, test } from "bun:test";
import type { Campaign, CampaignEnrollment, ConversationMessage, Lead, MessageStyles, ReplyIntent } from "./types";
import type { BackfeedState, MessageTrial } from "./backfeed";
import type { MessageContext, OutreachEvent } from "./outreach-events";

mock.module("server-only", () => ({}));
let state: Partial<BackfeedState> | undefined;
const read = mock(async () => ({ data: () => state }));
mock.module("./firebase", () => ({ getDb: () => ({
  collection: () => ({ doc: () => ({ get: read }) }),
}) }));
const { buildOutreachEvent } = await import("./outreach-events");
const { backfeedForMessage, learnFromMessages, poolTrials } = await import("./backfeed-messages");

const DAY = 86_400_000;
const HOUR = 3_600_000;
const now = Date.parse("2026-12-24T12:00:00Z");
const iso = (t: number) => new Date(t).toISOString();
const workspaceId = "workspace";
const campaign = {
  workspaceId, id: "campaign", draftRevision: "revision1", sendWindow: "business",
  steps: [
    { type: "message", id: "first", messageTemplate: "" },
    { type: "wait", id: "wait", delayMinutes: 1440 },
    { type: "wait", id: "wait2", delayMinutes: 1440 },
    { type: "message", id: "second", messageTemplate: "" },
  ],
} as Campaign;

type Reply = ReplyIntent | "unlabelled";

// One lead's thread, built the way the app records it. Every further reply
// answers an AI reply of ours, not the message under test.
function thread(id: string, options: {
  at: number;
  styles?: Partial<MessageStyles>;
  message?: number;
  replies?: Reply[];
  replyAfter?: number;
  send?: Partial<MessageContext>;
}) {
  const { at, message = 1, replies = [], replyAfter = HOUR } = options;
  const lead = { id, workspaceId, name: "Sam", location: "London, United Kingdom" } as Lead;
  const enrollment = { id, leadId: id, campaignId: campaign.id, currentStepIndex: 0 } as CampaignEnrollment;
  const base = { workspaceId, leadId: id, accountId: "sender" };
  const said: ConversationMessage[] = Array.from({ length: message - 1 }, (_, index) =>
    ({ id: `before-${index}`, createdAt: iso(at - DAY), direction: "outbound" }) as ConversationMessage);
  const events = [buildOutreachEvent({
    ...base, lead, campaign, enrollment, kind: "outbound", source: "sequence_ai", at: iso(at), messageId: "send",
    previous: [...said], body: "Their private words",
    styles: options.styles && { message, short: false, question: false, ...options.styles }, ...options.send,
  }).event];
  said.push({ id: "send", createdAt: iso(at), direction: "outbound" } as ConversationMessage);
  replies.forEach((intent, index) => {
    const when = at + replyAfter + index * 2 * DAY;
    const reply = { ...base, at: iso(when), messageId: `reply-${index}` };
    events.push(buildOutreachEvent({ ...reply, kind: "inbound", previous: [...said] }).event);
    if (intent !== "unlabelled") events.push(buildOutreachEvent({ ...reply, kind: "classified", intent, confidence: 0.9 }).event);
    said.push({ id: `reply-${index}`, createdAt: iso(when), direction: "inbound" } as ConversationMessage);
    events.push(buildOutreachEvent({
      ...base, kind: "outbound", source: "ai_reply", at: iso(when + HOUR), messageId: `answer-${index}`, previous: [...said],
    }).event);
    said.push({ id: `answer-${index}`, createdAt: iso(when + HOUR), direction: "outbound" } as ConversationMessage);
  });
  return events;
}

// A number that looks random but is the same on every run.
function seeded(seed: number) {
  let value = seed;
  return () => {
    value = (value * 1664525 + 1013904223) % 4294967296;
    return value / 4294967296;
  };
}

const trialOf = (events: OutreachEvent[], style: MessageTrial["style"] = "short", message = 1, gaps?: string[]) =>
  learnFromMessages(workspaceId, events, now, gaps).trials.find((t) => t.style === style && t.message === message);

// `answers` of `count` leads give this reply.
const side = (name: string, short: boolean, count: number, answers: number, intent: Reply, at = now - 20 * DAY) =>
  Array.from({ length: count }, (_, i) =>
    thread(`${name}-${i}`, { at: at + i * 60_000, styles: { short }, replies: i < answers ? [intent] : [] })).flat();

beforeEach(() => {
  state = undefined;
  read.mockClear();
});

test("the more a style proves itself, the more new messages get it, and a worse one fades out", () => {
  const share = (count: number, changed: number, usual: number) =>
    trialOf([
      ...side("new", true, count, count * changed, "warm"), ...side("old", false, count, count * usual, "warm"),
    ])!.chance;
  const better = [20, 80, 320].map((count) => share(count, 0.2, 0.05));
  const worse = [20, 80, 320].map((count) => share(count, 0.05, 0.2));
  expect(better[0]).toBeGreaterThan(0.5);
  expect(better[1]).toBeGreaterThan(better[0]);
  // Never all of it: a result that was luck has to be able to turn around.
  expect(better[2]).toBe(0.9);
  expect(worse[0]).toBeLessThan(0.5);
  expect(worse[1]).toBeLessThan(worse[0]);
  expect(worse[2]).toBe(0.1);
  expect(share(320, 0.1, 0.1)).toBeCloseTo(0.5, 5);
});

test("left running for a year, the messages it sends bring more than the usual brief did, and never much less", () => {
  // Answers per message with the usual brief, and with the new style.
  const year = (usual: number, changed: number, seed: number) => {
    const random = seeded(seed);
    const events: OutreachEvent[] = [];
    let chance = 0.5;
    let extra = 0;
    let sent = 0;
    const start = now - 12 * 30 * DAY;
    for (let month = 0; month < 12; month += 1) {
      const from = start + month * 30 * DAY;
      for (let i = 0; i < 100; i += 1) {
        const short = random() < chance;
        const replied = random() < (short ? changed : usual);
        extra += short ? changed - usual : 0;
        sent += 1;
        events.push(...thread(`${month}-${i}`, {
          at: from + Math.floor(random() * 30) * DAY, styles: { short }, replies: replied ? ["warm"] : [],
        }));
      }
      const today = from + 30 * DAY;
      chance = learnFromMessages(workspaceId, events.filter((event) => Date.parse(event.at) <= today), today)
        .trials.find((trial) => trial.style === "short")!.chance;
    }
    return { extra: extra / sent, chance };
  };
  const average = (runs: { extra: number; chance: number }[], key: "extra" | "chance") =>
    runs.reduce((sum, run) => sum + run[key], 0) / runs.length;
  const seeds = [1, 2, 3, 4, 5, 6, 7, 8];
  const helps = seeds.map((seed) => year(0.08, 0.16, seed));
  const hurts = seeds.map((seed) => year(0.16, 0.08, seed));
  expect(average(helps, "chance")).toBeGreaterThan(0.75);
  expect(average(hurts, "chance")).toBeLessThan(0.25);
  // Half of every gain is there from the first day. Learning has to add to it,
  // and cut the cost of a bad style to well under half.
  expect(average(helps, "extra")).toBeGreaterThan(0.04 * 1.3);
  expect(average(hurts, "extra")).toBeGreaterThan(-0.04 * 0.7);
}, 30_000);

test("a style is judged against messages of the same weeks, or a good month would pass for a good style", () => {
  // In the quiet month most messages were usual, in the good one most were new.
  // Inside each month the style made no difference.
  const quiet = now - 100 * DAY;
  const good = now - 20 * DAY;
  const events = [
    ...side("a", true, 40, 2, "warm", quiet), ...side("b", false, 160, 8, "warm", quiet),
    ...side("c", true, 160, 64, "warm", good), ...side("d", false, 40, 16, "warm", good),
  ];
  expect(trialOf(events)!.chance).toBeCloseTo(0.5, 5);
  expect(trialOf(events)!.changed).toEqual({ sent: 200, answered: 66, refused: 0 });
});

test("the message that started the talk gets the credit for the booking, not the last thing we wrote", () => {
  const talks = (short: boolean, replies: Reply[]) => Array.from({ length: 30 }, (_, i) =>
    thread(`${short}-${i}`, { at: now - 40 * DAY + i * HOUR, styles: { short }, replies: i < 6 ? replies : [] })).flat();
  // Both sides are answered equally often. Only the short one leads somewhere.
  const events = [...talks(true, ["question", "meeting_booked"]), ...talks(false, ["question", "neutral"])];
  expect(trialOf(events)!.chance).toBeGreaterThan(0.6);
  // Strong interest long after the opener belongs to something else.
  const late = [...talks(true, ["question"]), ...talks(false, ["question"])];
  const booking = buildOutreachEvent({
    workspaceId, leadId: "true-0", accountId: "sender", kind: "classified", messageId: "later", intent: "hot", confidence: 0.9,
    at: iso(now - 12 * DAY),
  }).event;
  const inbound = buildOutreachEvent({
    workspaceId, leadId: "true-0", accountId: "sender", kind: "inbound", messageId: "later", at: iso(now - 12 * DAY), previous: [],
  }).event;
  expect(trialOf([...late, inbound, booking])).toEqual(trialOf(late)!);
});

test("more answers do not win when they are refusals", () => {
  const events = [...side("new", true, 60, 24, "negative"), ...side("old", false, 60, 6, "warm")];
  expect(trialOf(events)!.chance).toBeLessThan(0.2);
  expect(trialOf(events)!.changed).toEqual({ sent: 60, answered: 0, refused: 24 });
  // A holiday notice is no answer.
  const away = [...side("new", true, 60, 24, "ooo"), ...side("old", false, 60, 0, "warm")];
  expect(trialOf(away)!.chance).toBeCloseTo(0.5, 5);
});

test("only a first contact that had its week to be answered counts, once per lead, from this workspace", () => {
  const usual = side("old", false, 40, 4, "warm");
  const count = (events: OutreachEvent[], gaps?: string[]) => trialOf([...usual, ...events], "short", 1, gaps)?.changed.sent ?? 0;
  const one = (id: string, send: Partial<MessageContext> = {}, at = now - 20 * DAY) =>
    thread(id, { at, styles: { short: true }, send });
  expect(count(one("x"))).toBe(1);
  expect(count([...one("x"), ...one("x", {}, now - 15 * DAY)])).toBe(1);
  expect(count(one("x", {}, now - 6 * DAY))).toBe(0);
  expect(count(one("x", { runNow: true }))).toBe(0);
  expect(count(one("x").map((event) => ({ ...event, priorReplies: 1 })))).toBe(0);
  expect(count(one("x").map((event) => ({ ...event, historical: true })))).toBe(0);
  expect(count(one("x").map((event) => ({ ...event, workspaceId: "other" })))).toBe(0);
  // An answer may be missing from a month that hit the event limit, so the
  // silence after a message sent just before it proves nothing either.
  expect(count(one("x"), ["2026-12"])).toBe(0);
  expect(count(one("x", {}, Date.parse("2026-11-20T12:00:00Z")), ["2026-12"])).toBe(0);
  expect(count(one("x", {}, Date.parse("2026-11-05T12:00:00Z")), ["2026-12"])).toBe(1);
});

test("what it stores names no lead and quotes no message", () => {
  const stored = JSON.stringify(learnFromMessages(workspaceId, side("old", false, 40, 4, "warm"), now));
  expect(stored).not.toContain("private");
  expect(stored).not.toContain("old-");
});

test("a follow-up hour needs strong proof, against follow-ups with the same number", () => {
  const sends = (name: string, hour: number, message: number, count: number, answers: number, source: "sequence_ai" | "sequence_template" = "sequence_template") =>
    Array.from({ length: count }, (_, i) => thread(`${name}-${i}`, {
      at: Date.parse("2026-12-01T00:10:00Z") + hour * HOUR, message, replies: i < answers ? ["warm"] : [], send: { source },
    })).flat();
  const hours = (events: OutreachEvent[]) => learnFromMessages(workspaceId, events, now).hours;
  expect(hours([...sends("noon", 12, 2, 150, 60), ...sends("nine", 9, 2, 150, 15)])).toEqual([{ window: "business", hour: 12 }]);
  // A few lucky answers move nothing.
  expect(hours([...sends("noon", 12, 2, 12, 3), ...sends("nine", 9, 2, 12, 1)])).toEqual([]);
  // The second message is answered more and leaves earlier than the third.
  // That is not the hour's doing.
  expect(hours([...sends("second", 12, 2, 150, 60), ...sends("third", 15, 3, 150, 15)])).toEqual([]);
  // The lead decides when the first message goes out, by accepting.
  expect(hours([...sends("noon", 12, 1, 150, 60), ...sends("nine", 9, 1, 150, 15)])).toEqual([]);
});

test("a deleted campaign's messages teach what they taught before, beside the ones still sent", () => {
  const noon = Date.parse("2026-12-01T12:10:00Z");
  const first = [...side("short", true, 60, 24, "warm"), ...side("long", false, 60, 6, "warm")];
  const followUps = [[0, 60], [-3 * HOUR, 15]].flatMap(([offset, answers]) =>
    Array.from({ length: 150 }, (_, i) => thread(`hour${offset}-${i}`, {
      at: noon + offset, message: 2, replies: i < answers ? ["warm"] : [], send: { source: "sequence_template" },
    })).flat());
  const before = learnFromMessages(workspaceId, [...first, ...followUps], now);
  expect(before.trials[0].chance).toBeGreaterThan(0.8);
  expect(before.hours).toEqual([{ window: "business", hour: 12 }]);
  const saved = new Map([["deleted", before.own.map(({ row }) => row)]]);
  const after = learnFromMessages(workspaceId, [], now, [], saved);
  expect(after).toEqual({ trials: before.trials, hours: before.hours, own: [] });
  // What another campaign sends is added, and only its own rows are saved again.
  const both = learnFromMessages(workspaceId, side("more", true, 10, 10, "warm"), now, [], saved);
  expect(both.trials[0].changed).toMatchObject({ sent: 70, answered: 34 });
  expect(both.own).toHaveLength(10);
});

const ask = (id = "lead", overrides: Partial<Parameters<typeof backfeedForMessage>[0]> = {}) =>
  backfeedForMessage({ enabled: true, campaign, enrollment: { id }, fromStepIndex: 0, ...overrides });
const trial = (message: number, chance: number, style: MessageTrial["style"] = "short"): MessageTrial => ({
  message, style, chance, gain: 0, spread: 0.1,
  usual: { sent: 0, answered: 0, refused: 0 }, changed: { sent: 0, answered: 0, refused: 0 },
});

test("it tries both sides from the first message on, then follows the learned share for that message", async () => {
  const share = async (style: "short" | "question", fromStepIndex = 0) => {
    let changed = 0;
    for (let i = 0; i < 400; i += 1) if ((await ask(`lead-${i}`, { fromStepIndex })).styles![style]) changed += 1;
    return changed / 400;
  };
  // Without a record: the workspace's first daily run is still to come.
  expect(await share("short")).toBeGreaterThan(0.4);
  expect(await share("short")).toBeLessThan(0.6);
  state = { mode: "watching", messageTrials: [trial(1, 0.9), trial(1, 0.1, "question"), trial(2, 0.1)] };
  expect(await share("short")).toBeGreaterThan(0.84);
  expect(await share("question")).toBeLessThan(0.16);
  // The next message is a different trial, also when two waits come first.
  expect(await share("short", 1)).toBeLessThan(0.16);
  expect((await ask("lead", { fromStepIndex: 1 })).styles!.message).toBe(2);
  // Styles are drawn apart, so all of them can be compared over the same leads.
  state = undefined;
  let both = 0;
  for (let i = 0; i < 400; i += 1) {
    const { styles } = await ask(`lead-${i}`);
    if (styles!.short && styles!.question) both += 1;
  }
  expect(both / 400).toBeGreaterThan(0.18);
  expect(both / 400).toBeLessThan(0.32);
});

test("writing a lead's message again keeps its style, or the owner's refresh would be a new roll of the dice", async () => {
  const first = await ask("lead");
  for (let i = 0; i < 5; i += 1) expect(await ask("lead")).toEqual(first);
});

test("the owner's own words and rules are never part of a trial, and switched off means untouched", async () => {
  state = { mode: "watching", messageHours: [{ window: "business", hour: 12 }] };
  const owned = (patch: object, step: object = {}) => ask("lead", {
    campaign: { ...campaign, ...patch, steps: [{ ...campaign.steps[0], ...step }] } as Campaign,
  });
  expect((await owned({})).styles).toBeDefined();
  for (const result of [
    await owned({}, { messageTemplate: "Hi, my words." }),
    await owned({ writingRulesEnabled: true, writingInstructions: "Speak plainly." }),
    await owned({ writingRulesEnabled: true }, { writingRules: { writingInstructions: "Ask about bookings." } }),
    await owned({ writingRulesEnabled: true }, { writingRules: { exampleMessages: ["Hi Lucas"] } }),
    await owned({ writingRulesEnabled: true }, { writingRules: { requireClosingQuestion: true } }),
    await ask("lead", { enrollment: { id: "lead", messageEdits: { first: "My words" } } }),
  ]) {
    // The hour may still help: it does not touch the text.
    expect(result).toEqual({ hour: 12 });
  }
  expect((await owned({ sendWindow: "always" })).hour).toBeUndefined();
  state = { mode: "off", messageHours: [{ window: "business", hour: 12 }] };
  expect(await ask()).toEqual({});
  // Only the invite order stopped itself. Message trials have their own results.
  state = { mode: "paused", messageHours: [{ window: "business", hour: 12 }] };
  expect((await ask()).styles).toBeDefined();
  read.mockClear();
  expect(await ask("lead", { enabled: false })).toEqual({});
  expect(await ask("lead", { enabled: undefined })).toEqual({});
  expect(read).not.toHaveBeenCalled();
});

test("a record that cannot be read costs the trial, never the message", async () => {
  read.mockImplementationOnce(async () => { throw new Error("14 UNAVAILABLE"); });
  expect(await ask()).toEqual({});
});

test("the owner's report adds up workspaces by how sure each one is", () => {
  const sure = { ...trial(1, 0.9), gain: 0.08, spread: 0.04, changed: { sent: 300, answered: 60, refused: 3 } };
  const unsure = { ...trial(1, 0.5), gain: 0, spread: 0.0999 };
  const [pooled] = poolTrials([sure, unsure]);
  expect(pooled.gain).toBeCloseTo(0.08, 2);
  expect(pooled.changed.sent).toBe(300);
  // Two workspaces that agree are surer together than either is alone.
  expect(poolTrials([sure, sure])[0].chance).toBeGreaterThan(poolTrials([sure])[0].chance);
  expect(poolTrials([sure])[0].spread).toBeCloseTo(0.04, 6);
});
