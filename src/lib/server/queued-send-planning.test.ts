import { afterEach, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import type { Campaign, CampaignEnrollment, Workspace } from "./types";

mock.module("server-only", () => ({}));
mock.module("./lead-avatar-cache", () => ({ queueLeadAvatarPersist: () => undefined }));
const firebase = await import("./firebase");

type Document = Record<string, unknown>;
type Filter = [field: string, op: string, value: unknown];
const documents = new Map<string, Document>();
const versions = new Map<string, number>();
// Lets a test change a document between the pass reading it and writing it.
let beforeUpdate: ((key: string) => void) | undefined;

const write = (key: string, value: Document) => {
  documents.set(key, value);
  versions.set(key, (versions.get(key) ?? 0) + 1);
};
type Update = { key: string; patch: Document; precondition?: { lastUpdateTime?: unknown } };
// All of them or none, like a Firestore batch.
const applyUpdates = (updates: Update[]) => {
  for (const { key } of updates) beforeUpdate?.(key);
  if (updates.some(({ key, precondition }) => precondition && precondition.lastUpdateTime !== versions.get(key))) {
    throw Object.assign(new Error("FAILED_PRECONDITION"), { code: 9 });
  }
  for (const { key, patch } of updates) write(key, { ...documents.get(key), ...patch });
};
const reference = (key: string) => ({
  id: key.split("/")[1],
  key,
  get: async () => snapshot(key),
  update: async (patch: Document, precondition?: Update["precondition"]) => applyUpdates([{ key, patch, precondition }]),
});
const snapshot = (key: string) => ({
  id: key.split("/")[1],
  exists: documents.has(key),
  data: () => documents.get(key),
  ref: reference(key),
  updateTime: versions.get(key),
});
const matches = (doc: Document, [field, op, value]: Filter) => {
  const actual = doc[field] as string;
  if (op === "==") return actual === value;
  if (op === "in") return (value as unknown[]).includes(actual);
  if (op === ">") return actual > (value as string);
  return actual >= (value as string);
};
const query = (name: string, filters: Filter[] = [], order = "", max = Infinity) => ({
  where: (...filter: Filter) => query(name, [...filters, filter], order, max),
  orderBy: (field: string) => query(name, filters, field, max),
  limit: (count: number) => query(name, filters, order, count),
  select: () => query(name, filters, order, max),
  get: async () => ({
    docs: [...documents.keys()]
      .filter((key) => key.startsWith(`${name}/`))
      .filter((key) => filters.every((filter) => matches(documents.get(key)!, filter)))
      .sort((a, b) =>
        String(documents.get(a)![order]).localeCompare(String(documents.get(b)![order])),
      )
      .slice(0, max)
      .map(snapshot),
  }),
});
mock.module("./firebase", () => ({
  ...firebase,
  getDb: () => ({
    collection: (name: string) => ({
      ...query(name),
      doc: (id: string) => reference(`${name}/${id}`),
    }),
    batch: () => {
      const updates: Update[] = [];
      return {
        update: ({ key }: { key: string }, patch: Document, precondition?: Update["precondition"]) =>
          updates.push({ key, patch, precondition }),
        commit: async () => applyUpdates(updates),
      };
    },
    getAll: async (...refs: { get: () => unknown }[]) => Promise.all(refs.map((ref) => ref.get())),
  }),
}));

const { bringQueuedMessagesForward, planActionSlots } = await import("./data");
const { SLOT_MINUTES } = await import("./send-schedule");

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const now = Date.parse("2026-12-10T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const dayOf = (ms: number) => iso(ms).slice(0, 10);

const workspace = {
  id: "ws",
  timezone: "UTC",
  settings: { dailyInviteLimit: 30, dailyMessageLimit: 30 },
} as Workspace;
const campaign = {
  id: "c1",
  workspaceId: "ws",
  status: "active",
  linkedInAccountId: "account",
  steps: [
    { id: "connect", type: "connect", includeNote: false, noteTemplate: "" },
    { id: "wait", type: "wait", delayMinutes: 5 },
    { id: "first", type: "message", messageTemplate: "" },
    { id: "wait-2", type: "wait", delayMinutes: 3 * 24 * 60 },
    { id: "second", type: "message", messageTemplate: "" },
  ],
} as Campaign;

const saveEnrollment = (id: string, patch: Partial<CampaignEnrollment>) =>
  write(`campaignEnrollments/${id}`, {
    id,
    workspaceId: "ws",
    campaignId: "c1",
    leadId: id,
    status: "queued",
    currentStepIndex: 0,
    nextActionAt: iso(now),
    createdAt: iso(now),
    updatedAt: iso(now),
    ...patch,
  });
const saveInvite = (id: string, at: number, patch: Partial<CampaignEnrollment> = {}) =>
  saveEnrollment(id, { nextActionAt: iso(at), ...patch });
const saveMessage = (id: string, at: number, patch: Partial<CampaignEnrollment> = {}) =>
  saveEnrollment(id, {
    status: "connected",
    currentStepIndex: 2,
    nextActionAt: iso(at),
    ...patch,
  });
const storedTime = (id: string) =>
  Date.parse(documents.get(`campaignEnrollments/${id}`)!.nextActionAt as string);
const planOne = async (id: string, kind: "invite" | "message", earliestAt = now) =>
  (await planActionSlots({ workspace, campaign, actions: [{ id, kind, earliestAt }] })).get(id)!;
const countByDay = (times: number[]) => {
  const counts: Record<string, number> = {};
  for (const time of times) counts[dayOf(time)] = (counts[dayOf(time)] ?? 0) + 1;
  return counts;
};

beforeEach(() => {
  setSystemTime(new Date(now));
  documents.clear();
  versions.clear();
  beforeUpdate = undefined;
  write("workspaces/ws", workspace);
  write("campaigns/c1", campaign);
});
afterEach(() => {
  setSystemTime();
});

// The tick reschedules invites one at a time once the day's cap is spent. With
// only today's sends counted, each one saw an empty tomorrow, so a day that
// sends 30 invites was booked with up to 288.
test("invites past the daily cap are spread over days that can send them", async () => {
  write("usageDays/sender-account-2026-12-10", { invites: 30 });
  const times: number[] = [];
  for (let index = 0; index < 90; index += 1) {
    const at = await planOne(`invite-${index}`, "invite");
    saveInvite(`invite-${index}`, at);
    times.push(at);
  }
  expect(countByDay(times)).toEqual({ "2026-12-11": 30, "2026-12-12": 30, "2026-12-13": 30 });
});

// Leftover invites go to the end of the line. When the planner read only part of
// a long line, the first day it could not see looked empty and took them all.
// 10 a day in business hours is the longest a queue this deep can stretch.
test("the daily cap holds at the end of a very long queue", async () => {
  const settings = { dailyInviteLimit: 10, dailyMessageLimit: 20 };
  const times: number[] = [];
  for (let opening = now - 3 * HOUR + DAY; times.length < 2600; opening += DAY) {
    if ([0, 6].includes(new Date(opening).getUTCDay())) continue;
    for (let index = 0; index < 10; index += 1) times.push(opening + index * 5 * MINUTE);
  }
  times.forEach((at, index) => saveInvite(`queued-${index}`, at));
  write("usageDays/sender-account-2026-12-10", { invites: 10 });

  for (let index = 0; index < 25; index += 1) {
    const id = `new-${index}`;
    const plan = await planActionSlots({
      workspace: { ...workspace, settings } as Workspace,
      campaign: { ...campaign, sendWindow: "business" } as Campaign,
      actions: [{ id, kind: "invite", earliestAt: now }],
    });
    saveInvite(id, plan.get(id)!);
    times.push(plan.get(id)!);
  }
  expect(Math.max(...Object.values(countByDay(times)))).toBe(10);
});

// Someone who just accepted is the warmest lead in the queue. A 5-minute wait
// must not turn into days because strangers are queued for an invite.
test("a first message goes out at its wait step, however many invites are queued", async () => {
  for (let index = 0; index < 800; index += 1) {
    saveInvite(`invite-${index}`, now + (index + 1) * 5 * MINUTE);
  }
  expect(await planOne("message", "message", now + 5 * MINUTE)).toBe(now + 5 * MINUTE);
});

test("messages still keep a full slot apart from each other", async () => {
  saveMessage("queued", now + 5 * MINUTE);
  expect(await planOne("message", "message", now + 5 * MINUTE)).toBe(now + (5 + SLOT_MINUTES) * MINUTE);
});

test("queued messages use up their day's message cap", async () => {
  write("usageDays/sender-account-2026-12-10", { messages: 10 });
  for (let index = 0; index < 20; index += 1) {
    saveMessage(`queued-${index}`, now + (index + 1) * 5 * MINUTE);
  }
  expect(dayOf(await planOne("message", "message"))).toBe("2026-12-11");
});

// A paused agent's leads are parked a day ahead and send nothing when that time
// comes, so counting them would leave the account's other agents idle.
test("parked and paused outreach does not use up a day's cap", async () => {
  write("campaigns/c2", { ...campaign, id: "c2", status: "paused" });
  for (let index = 0; index < 30; index += 1) {
    const at = now + index * 5 * MINUTE;
    saveInvite(`parked-${index}`, at, { pausedDeferredAt: iso(now) });
    saveInvite(`paused-${index}`, at, { campaignId: "c2" });
  }
  expect(await planOne("invite", "invite")).toBe(now);
});

test("bringing queued messages forward never bursts or passes the daily cap", async () => {
  for (let index = 0; index < 800; index += 1) {
    saveInvite(`invite-${index}`, now + (index + 1) * 5 * MINUTE);
  }
  const ids = Array.from({ length: 45 }, (_, index) => `message-${index}`);
  ids.forEach((id, index) => {
    saveMessage(id, now + 5 * DAY + index * 5 * MINUTE, { updatedAt: iso(now - DAY) });
  });
  write("usageDays/sender-account-2026-12-10", { messages: 5 });

  expect(await bringQueuedMessagesForward("ws")).toBe(45);

  const times = ids.map(storedTime).sort((a, b) => a - b);
  expect(times[0]).toBeGreaterThanOrEqual(now);
  times.slice(1).forEach((time, index) => {
    expect(time - times[index]).toBeGreaterThanOrEqual(5 * MINUTE);
  });
  // 5 already went out today, so 25 more fit under the cap of 30.
  expect(countByDay(times)).toEqual({ "2026-12-10": 25, "2026-12-11": 20 });
});

// Messages that are already on time are not moved, so the late ones have to fit
// around them rather than be planned as if they had made room.
test("messages brought forward make room for the ones that stay put", async () => {
  const onTime = Array.from({ length: 6 }, (_, index) => `on-time-${index}`);
  onTime.forEach((id, index) => {
    saveMessage(id, now + (index + 1) * 5 * MINUTE, { updatedAt: iso(now - MINUTE) });
  });
  const late = Array.from({ length: 45 }, (_, index) => `late-${index}`);
  late.forEach((id, index) => {
    saveMessage(id, now + 5 * DAY + index * 5 * MINUTE, { updatedAt: iso(now - DAY) });
  });

  expect(await bringQueuedMessagesForward("ws")).toBe(45);

  expect(onTime.map(storedTime)).toEqual(onTime.map((_, index) => now + (index + 1) * 5 * MINUTE));
  const times = [...onTime, ...late].map(storedTime).sort((a, b) => a - b);
  times.slice(1).forEach((time, index) => {
    expect(time - times[index]).toBeGreaterThanOrEqual(5 * MINUTE);
  });
  expect(countByDay(times)).toEqual({ "2026-12-10": 30, "2026-12-11": 21 });
});

test("bringing messages forward respects the wait step and leaves retries alone", async () => {
  const later = now + 5 * DAY;
  // Second message: its three-day wait started yesterday.
  saveMessage("follow-up", later, {
    status: "message_sent",
    currentStepIndex: 4,
    updatedAt: iso(now - DAY),
  });
  saveMessage("retry", later, { lastError: "rejected", updatedAt: iso(now - DAY) });
  saveMessage("on-time", now + 4 * MINUTE, { updatedAt: iso(now - MINUTE) });

  await bringQueuedMessagesForward("ws");

  expect(storedTime("follow-up")).toBe(now + 2 * DAY);
  expect(storedTime("retry")).toBe(later);
  expect(storedTime("on-time")).toBe(now + 4 * MINUTE);
});

// The lead can answer while the pass is running. Overwriting that would put a
// canned message back in front of a reply.
test("a message that changed after it was read is not moved, and the others still are", async () => {
  saveMessage("message", now + 5 * DAY, { updatedAt: iso(now - DAY) });
  saveMessage("other", now + 5 * DAY + HOUR, { updatedAt: iso(now - DAY) });
  beforeUpdate = (key) => {
    if (key !== "campaignEnrollments/message") return;
    beforeUpdate = undefined;
    write(key, { ...documents.get(key), status: "reply_received" });
  };
  expect(await bringQueuedMessagesForward("ws")).toBe(1);
  expect(storedTime("message")).toBe(now + 5 * DAY);
  expect(storedTime("other")).toBeLessThan(now + DAY);
});
