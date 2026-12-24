import { beforeEach, expect, mock, test } from "bun:test";
import { buildExclusionKeys } from "../exclusions";
import { backfeedArm, type BackfeedState } from "./backfeed";
import { localDayAndHour } from "./scheduling";
import { isWithinSendWindow } from "./send-schedule";
import type { AutomationSafetyMode } from "./automation-safety";
import type { Workspace } from "./types";

// Backfeed's daily run on a fake database: when it trades, when it must not,
// and what it leaves behind for the next tick. The scoring rules have their
// own tests (backfeed.test.ts), and so do the two writes (backfeed-slots.test.ts).

mock.module("server-only", () => ({}));
mock.module("./lead-avatar-cache", () => ({ queueLeadAvatarPersist: () => undefined }));

type Document = Record<string, unknown>;
const documents = new Map<string, Document>();
const requestedDocs = new Set<string>();
let transactions = 0;
let transactionFails = false;
// Single reads of a Backfeed record, outside the tick's one list of them.
let stateReads = 0;
// Runs once, right after the tick has listed the Backfeed records.
let afterStateList: (() => void) | undefined;
let afterClaim: (() => Promise<void>) | undefined;
const isDelete = (value: unknown) =>
  Boolean(value) && (value as object).constructor?.name === "DeleteTransform";
function merge(key: string, patch: Document) {
  const next = { ...documents.get(key) };
  for (const [field, value] of Object.entries(patch)) {
    if (isDelete(value)) delete next[field];
    else next[field] = value;
  }
  documents.set(key, next);
}
const snapshot = (key: string) => {
  const data = documents.get(key);
  return { id: key.split("/")[1], exists: Boolean(data), data: () => data, get: (field: string) => data?.[field] };
};
const reference = (key: string) => ({
  key,
  get: async () => {
    if (key.startsWith("backfeedState/")) stateReads += 1;
    return snapshot(key);
  },
  set: async (patch: Document) => merge(key, patch),
});
function query(name: string, filters: [string, string, unknown][], limit = Infinity) {
  const matches = () => [...documents.keys()]
    .filter((key) => key.startsWith(`${name}/`) && filters.every(([field, op, value]) => {
      const actual = documents.get(key)![field] as string;
      if (op === "in") return (value as string[]).includes(actual);
      if (op === ">=") return actual >= (value as string);
      if (op === "<=") return actual <= (value as string);
      return actual === value;
    }))
    .slice(0, limit);
  return {
    where: (field: string, op: string, value: unknown) => query(name, [...filters, [field, op, value]]),
    select: () => query(name, filters),
    limit: (n: number) => query(name, filters, n),
    count: () => ({ get: async () => ({ data: () => ({ count: matches().length }) }) }),
    get: async () => {
      const docs = matches().map(snapshot);
      if (name === "campaignEnrollments" && afterClaim) {
        const hook = afterClaim;
        afterClaim = undefined;
        await hook();
      }
      if (name === "backfeedState" && afterStateList) {
        const hook = afterStateList;
        afterStateList = undefined;
        hook();
      }
      return { docs, size: docs.length };
    },
  };
}
const firebase = await import("./firebase");
mock.module("./firebase", () => ({
  ...firebase,
  getDb: () => ({
    collection: (name: string) => ({ doc: (id: string) => reference(`${name}/${id}`), ...query(name, []) }),
    getAll: async (...args: unknown[]) =>
      (args.filter((arg) => typeof (arg as { key?: string }).key === "string") as { key: string }[]).map((ref) => {
        requestedDocs.add(ref.key);
        return snapshot(ref.key);
      }),
    runTransaction: async <T>(fn: (transaction: {
      get: (ref: { key: string }) => Promise<ReturnType<typeof snapshot>>;
      set: (ref: { key: string }, patch: Document) => void;
    }) => Promise<T>) => {
      transactions += 1;
      if (transactionFails) throw new Error("10 ABORTED: too much contention");
      return fn({ get: async (ref) => snapshot(ref.key), set: (ref, patch) => merge(ref.key, patch) });
    },
  }),
}));

type WindowCheck = (
  rows: Array<{ id: string; campaignId: string; leadId: string }>,
) => Promise<(id: string, slot: string) => boolean>;
let enabled: Workspace[];
let planActive: boolean;
let blockListFails: boolean;
let restoreLeft = 0;
let restoreFails = false;
let swapFails: string | undefined;
let accounts: { id: string; accountId: string; status: string; displayName?: string }[];
let windowCheck: WindowCheck | undefined;
const swaps: { promote: string; demote: string; sender: string }[] = [];
const restores: string[] = [];
const logs: string[] = [];
const data = await import("./data");
mock.module("./data", () => ({
  ...data,
  claimSystemTask: async () => true,
  listBackfeedWorkspaces: async () => enabled,
  listOwnerLinkedInAccountRows: async () => accounts,
  listLinkedInAccounts: async () => accounts.filter((account) => account.status === "connected"),
  listAgents: async () => [],
  getInviteCooldown: async () => null,
  logAutomationRun: async (run: { message: string }) => {
    logs.push(run.message);
  },
  swapBackfeedSlots: async (input: { sender: string; promote: { id: string }; demote: { id: string } }) => {
    if (input.promote.id === swapFails) throw new Error("10 ABORTED: too much contention");
    swaps.push({ promote: input.promote.id, demote: input.demote.id, sender: input.sender });
    return true;
  },
  restoreBackfeedSlots: async (workspaceId: string, check?: WindowCheck) => {
    restores.push(workspaceId);
    windowCheck = check;
    if (restoreFails) throw new Error("14 UNAVAILABLE: queue unreadable");
    return { moved: 4, left: restoreLeft };
  },
}));
const blacklist = await import("./blacklist");
mock.module("./blacklist", () => ({
  ...blacklist,
  getExclusionKeys: async () => {
    if (blockListFails) throw new Error("block list unreadable");
    return buildExclusionKeys([]);
  },
}));
mock.module("./subscription", () => ({ hasActiveSubscription: () => planActive }));
const { runBackfeed, runBackfeedForWorkspace, undoBackfeed } = await import("./backfeed-run");

const DAY = 86_400_000;
const HOUR = 3_600_000;
const live: AutomationSafetyMode = { disabled: false, dryRun: false, pausedWorkspaceIds: new Set() };
const workspace = {
  id: "ws", ownerId: "ws", timezone: "UTC", settings: { backfeedEnabled: true, dailyInviteLimit: 3 },
} as unknown as Workspace;
const state = () => documents.get("backfeedState/ws") as Partial<BackfeedState> | undefined;
const iso = (ms: number) => new Date(ms).toISOString();
const queuedRows = (prefix: string) =>
  [...documents].filter(([key]) => key.startsWith(`campaignEnrollments/${prefix}`)) as [string, Document][];

// Enrollment ids in the half Backfeed may rank.
function treatedIds(prefix: string, count: number) {
  const ids: string[] = [];
  for (let index = 0; ids.length < count; index += 1) {
    if (index >= 10_000) throw new Error("backfeedArm never returned treated");
    if (backfeedArm(`${prefix}-${index}`) === "treated") ids.push(`${prefix}-${index}`);
  }
  return ids;
}

// Fourteen weeks of answered invites from one LinkedIn account. The "good"
// campaign's leads accept three times in five, the "weak" campaign's three
// times in twenty, so the scores are proven here. `accepts` can overrule that.
function seedHistory(accepts?: (id: string, sentAt: number) => boolean | undefined) {
  const now = Date.now();
  for (let day = 0; day < 98; day += 1) {
    for (let slot = 0; slot < 12; slot += 1) {
      const campaign = slot % 2 === 0 ? "good" : "weak";
      const index = day * 6 + Math.floor(slot / 2);
      const id = `${campaign}-old-${index}`;
      const sentAt = now - (125 - day) * DAY + slot * HOUR;
      const accepted = accepts?.(id, sentAt) ?? (campaign === "good" ? index % 5 < 3 : index % 20 < 3);
      documents.set(`campaignEnrollments/${id}`, {
        workspaceId: "ws", leadId: id, campaignId: campaign, currentStepIndex: 1,
        status: accepted ? "connected" : "stopped", ...(accepted ? {} : { inviteExpired: true }),
        connectionSentAt: iso(sentAt), updatedAt: iso(sentAt + 21 * DAY), nextActionAt: iso(sentAt + 21 * DAY),
      });
      documents.set(`leads/${id}`, {
        workspaceId: "ws", outreachStatus: accepted ? "connected" : "invited",
        signalType: campaign === "good" ? "post_comment" : "profile_search", leadReason: "", fitScore: 80,
        groupIds: [`group-${campaign}`], name: "Ada Lovelace",
      });
    }
  }
}

function addWaiting(id: string, campaign: string, slotAt: number, leadId = id) {
  documents.set(`campaignEnrollments/${id}`, {
    workspaceId: "ws", leadId, campaignId: campaign, status: "queued", currentStepIndex: 0,
    nextActionAt: iso(slotAt), updatedAt: iso(Date.now() - DAY),
  });
  if (leadId !== id) return;
  documents.set(`leads/${id}`, {
    workspaceId: "ws", outreachStatus: "new",
    signalType: campaign === "good" ? "post_comment" : "profile_search", leadReason: "", fitScore: 80,
    groupIds: [`group-${campaign}`], name: "Grace Hopper", linkedInUrl: `https://www.linkedin.com/in/${id}`,
  });
}

// Scores proven on the 13 daily runs before this one, so today's run may act.
const proven = (extra: Partial<BackfeedState> = {}) =>
  documents.set("backfeedState/ws", {
    workspaceId: "ws", mode: "watching", provenDays: 13,
    lastRunDay: localDayAndHour("UTC", Date.now() - DAY).day, ...extra,
  });

function switchOff() {
  enabled = [];
  merge("workspaces/ws", { settings: { backfeedEnabled: false } });
}

// One workspace with Backfeed on. Weak leads hold the next invites, good leads
// wait ten days and more out: inside the three weeks a lead may be moved back.
function seed(accepts?: Parameters<typeof seedHistory>[0]) {
  documents.clear();
  documents.set("workspaces/ws", { timezone: "UTC", settings: { backfeedEnabled: true, dailyInviteLimit: 3 } });
  for (const campaign of ["good", "weak"]) {
    documents.set(`campaigns/${campaign}`, {
      workspaceId: "ws", name: campaign, status: "active", steps: [{ type: "connect" }, { type: "message" }],
      groupId: `group-${campaign}`, sendWindow: "always", linkedInAccountId: "acc",
    });
  }
  seedHistory(accepts);
  const now = Date.now();
  treatedIds("weak-waiting", 6).forEach((id, index) => addWaiting(id, "weak", now + (3 + index * 4) * HOUR));
  treatedIds("good-waiting", 6).forEach((id, index) => addWaiting(id, "good", now + (10 + index) * DAY));
  proven();
}

beforeEach(() => {
  requestedDocs.clear();
  swaps.length = 0;
  restores.length = 0;
  restoreLeft = 0;
  restoreFails = false;
  logs.length = 0;
  transactions = 0;
  transactionFails = false;
  afterStateList = undefined;
  afterClaim = undefined;
  enabled = [workspace];
  planActive = true;
  blockListFails = false;
  swapFails = undefined;
  windowCheck = undefined;
  accounts = [{ id: "acc", accountId: "li-1", status: "connected" }];
  seed();
});

test("trades once a day: the good leads take the next slots, and a second tick that day changes nothing", async () => {
  expect(await runBackfeed(live)).toBe(6);
  expect(requestedDocs.has("conversations/ws-good-old-0")).toBe(true);
  expect(swaps.every((swap) => swap.promote.startsWith("good-waiting") && swap.demote.startsWith("weak-waiting"))).toBe(true);
  expect(new Set(swaps.map((swap) => swap.promote)).size).toBe(6);
  expect(swaps[0].sender).toBe("acc");
  expect(state()).toMatchObject({ mode: "acting", reason: "proven", provenDays: 14, movedLastRun: 6, movedTotal: 6, waiting: 12 });
  // The halves are compared from the first trade on.
  expect(state()!.actingSince).toBeDefined();
  expect(logs).toEqual(["Backfeed moved 6 invites ahead."]);

  // The claim, budget and result are durable. The next tick should spend nothing more.
  expect(transactions).toBe(3);
  expect(await runBackfeed(live)).toBe(0);
  expect(swaps.length).toBe(6);
  expect(transactions).toBe(3);
});

function seedMessages() {
  const at = iso(Date.now() - 10 * DAY);
  for (let i = 0; i < 60; i++) {
    const leadKey = String(i);
    const base = { at, workspaceId: "ws", leadKey, senderKey: "account" };
    documents.set(`outreachEvents/send-${i}`, {
      ...base, kind: "outbound", source: "sequence_ai", messageKey: "send-" + i, enrollmentKey: leadKey,
      step: 1, revisionKey: "v1", priorSends: 0, priorReplies: 0, words: i < 30 ? 15 : 32,
    });
    if (i >= 15) continue;
    documents.set(`outreachEvents/reply-${i}`, {
      ...base, kind: "inbound", messageKey: "reply-" + i, previousOutboundKey: "send-" + i,
    });
    documents.set(`outreachEvents/label-${i}`, {
      ...base, kind: "classified", messageKey: "reply-" + i, replyIntent: "hot", interested: true,
    });
  }
}

test("the daily claim learns from messages even while invite ranking watches, and switching off clears the advice", async () => {
  documents.delete("backfeedState/ws");
  seedMessages();
  expect(await runBackfeed(live)).toBe(0);
  expect(state()).toMatchObject({ mode: "watching", messagePreferences: [{ short: true }] });
  const spent = documents.get("automationLocks/backfeed-reads-ranking")!.used;
  expect(await runBackfeed(live)).toBe(0);
  expect(documents.get("automationLocks/backfeed-reads-ranking")!.used).toBe(spent);
  switchOff();
  await undoBackfeed("ws");
  expect(state()!.messagePreferences).toBeUndefined();
});

test("a collection gap disables message advice without breaking proven invite ordering", async () => {
  seedMessages();
  documents.set("automationLocks/gap", { backfeedGapMonth: iso(Date.now()).slice(0, 7) });
  expect(await runBackfeed(live)).toBe(6);
  expect(state()!.messageError).toContain("gap");
  expect(state()!.messagePreferences).toEqual([]);
  expect(state()!.lastError).toBeUndefined();
});

test("two server processes on the same tick: the one that claims the day second does nothing", async () => {
  // Both listed the records before either claimed. The claim is a transaction
  // that reads the day again, so one workspace is never traded twice in a day.
  afterStateList = () => merge("backfeedState/ws", { lastRunDay: localDayAndHour("UTC").day });
  expect(await runBackfeed(live)).toBe(0);
  expect(swaps).toEqual([]);
  expect(transactions).toBe(1);
});

test("one good day is not proof: nothing moves until the scores have held for two weeks of daily runs", async () => {
  // The back-test runs again every day. Where kinds do not differ at all, 4
  // workspaces in 10 read "proven" on some day out of 90.
  proven({ provenDays: 2 });
  expect(await runBackfeed(live)).toBe(0);
  expect(swaps).toEqual([]);
  expect(state()).toMatchObject({ mode: "watching", reason: "proving", provenDays: 3 });
  expect(state()!.aucLow).toBeGreaterThan(0.5);

  // Switched on for the first time: day one.
  documents.delete("backfeedState/ws");
  expect(await runBackfeed(live)).toBe(0);
  expect(state()).toMatchObject({ mode: "watching", reason: "proving", provenDays: 1 });
});

test("warming up counts the queue without paying to load waiting leads and reply threads", async () => {
  proven({ provenDays: 2 });
  addWaiting("undated", "good", Date.now());
  merge("campaignEnrollments/undated", { nextActionAt: "invalid" });
  expect(await runBackfeed(live)).toBe(0);
  expect(state()).toMatchObject({ waiting: 12, counted: 1176, accepted: 444, provenDays: 3 });
  expect(requestedDocs.size).toBe(1176);
  expect([...requestedDocs].every((key) => key.startsWith("leads/") && key.includes("-old-"))).toBe(true);
});

test("only watches while its scores are not proven in this workspace: when unsure the queue is left alone", async () => {
  // Same volumes, but which invite is accepted has nothing to do with its kind.
  seed((id) => Number(id.split("-").pop()) % 4 === 0);
  expect(await runBackfeed(live)).toBe(0);
  expect(swaps).toEqual([]);
  // A day that is not proven starts the count of proven days over.
  expect(state()).toMatchObject({ mode: "watching", reason: "scores_not_proven", movedTotal: 0, provenDays: 0 });
  expect(state()!.actingSince).toBeUndefined();
  expect(logs).toEqual([]);
});

test("the preview plans the same trades and writes nothing", async () => {
  const before = { ...state() };
  const run = await runBackfeedForWorkspace(workspace, { nowMs: Date.now(), write: false, state: state() });
  expect(run.mode).toBe("acting");
  expect(run.moves.length).toBe(6);
  expect(run.moved).toBe(0);
  expect(swaps).toEqual([]);
  expect(state()).toEqual(before);
  expect(documents.has("automationLocks/backfeed-reads-ranking")).toBe(false);
});

test("a preview cannot claim a second day of proof, trade while paused, or trade with the switch off", async () => {
  const nowMs = Date.now();
  const preview = (extra: Partial<BackfeedState>, ws = workspace) =>
    runBackfeedForWorkspace(ws, { nowMs, write: false, state: { ...state(), ...extra } });
  const today = await preview({ lastRunDay: localDayAndHour("UTC", nowMs).day });
  expect(today).toMatchObject({ mode: "watching", provenDays: 13, moves: [] });
  expect(today.skipped).toContain("already claimed");
  const paused = await preview({ mode: "paused", reason: "worse_negative", provenDays: 40 });
  expect(paused).toMatchObject({ mode: "paused", reason: "worse_negative", provenDays: 40, moves: [] });
  const off = await preview({}, { ...workspace, settings: { ...workspace.settings, backfeedEnabled: false } } as Workspace);
  expect(off.skipped).toContain("off");
  expect(off.moves).toEqual([]);
  expect(transactions).toBe(0);
});

test("a missed, failed or interrupted day breaks a run of otherwise good scores", async () => {
  for (const previous of [
    { lastRunDay: localDayAndHour("UTC", Date.now() - 7 * DAY).day },
    { lastRunDay: undefined },
    { lastError: "read failed" },
    { runId: "crashed-before-saving" },
  ]) {
    proven(previous);
    expect(await runBackfeed(live)).toBe(0);
    expect(state()).toMatchObject({ mode: "watching", provenDays: 1 });
    expect(state()!.runId).toBeUndefined();
  }
  expect(swaps).toEqual([]);
});

test("a switch-off during a run prevents its late result from reactivating the workspace", async () => {
  afterClaim = async () => {
    expect(state()!.runId).toBeDefined();
    switchOff();
    await undoBackfeed("ws");
  };
  expect(await runBackfeed(live)).toBe(0);
  expect(state()).toMatchObject({ mode: "off", movedLastRun: 0, restoreLeft: 0 });
  expect(state()!.runId).toBeUndefined();
  expect(state()!.lastRunDay).toBeUndefined();
  expect(logs).toEqual(["Backfeed put 4 invites back."]);
});

test("an undo based on an old list cannot reset an enabled workspace", async () => {
  const before = { ...state() };
  expect(await undoBackfeed("ws")).toBe(0);
  expect(restores).toEqual([]);
  expect(state()).toEqual(before);
});

test("the shared ranking allowance is reserved before loading profiles and never prevents undo", async () => {
  const key = "automationLocks/backfeed-reads-ranking";
  documents.set(key, { day: iso(Date.now()).slice(0, 10), used: 349_999 });
  await expect(runBackfeedForWorkspace(workspace, { write: false, nowMs: Date.now(), state: state() }))
    .rejects.toThrow(/daily ranking read limit/);
  expect(await runBackfeed(live)).toBe(0);
  expect(requestedDocs.size).toBe(0);
  expect(state()!.lastError).toContain("daily ranking read limit");
  expect(state()!.provenDays).toBe(0);
  expect(state()!.runId).toBeUndefined();
  expect(documents.get(key)!.used).toBe(349_999);
  expect(swaps).toEqual([]);
  switchOff();
  expect(await undoBackfeed("ws")).toBe(4);
  expect(restores).toEqual(["ws"]);
});

test("an oversized workspace stops at the count rather than ranking an incomplete queue", async () => {
  for (let i = 0; i < 50_001; i++) documents.set(`campaignEnrollments/large-${i}`, { workspaceId: "ws" });
  let queueDownloaded = false;
  afterClaim = async () => { queueDownloaded = true; };
  expect(await runBackfeed(live)).toBe(0);
  expect(queueDownloaded).toBe(false);
  expect(requestedDocs.size).toBe(0);
  expect(state()!.lastError).toContain("50,000 enrollments");
  expect(documents.has("automationLocks/backfeed-reads-ranking")).toBe(false);
  expect(swaps).toEqual([]);
});

test("a dry-run tick moves nothing and does not use up the day", async () => {
  const before = state()!.lastRunDay;
  expect(await runBackfeed({ ...live, dryRun: true })).toBe(0);
  expect(await runBackfeed({ ...live, disabled: true })).toBe(0);
  expect(state()!.lastRunDay).toBe(before);
  expect(await runBackfeed(live)).toBe(6);
});

test("waits, without using up the day, while outreach is switched off or the plan has lapsed", async () => {
  const before = state()!.lastRunDay;
  // The tick sends nothing then, so the times on waiting invites are not slots.
  enabled = [{ ...workspace, settings: { ...workspace.settings, outreachPaused: true } } as Workspace];
  expect(await runBackfeed(live)).toBe(0);
  enabled = [workspace];
  // Automation paused for this workspace by the operator.
  expect(await runBackfeed({ ...live, pausedWorkspaceIds: new Set(["ws"]) })).toBe(0);
  planActive = false;
  expect(await runBackfeed(live)).toBe(0);
  expect(state()!.lastRunDay).toBe(before);
  planActive = true;
  expect(await runBackfeed(live)).toBe(6);
});

test("a tick that listed the workspace before the owner switched Backfeed off trades nothing", async () => {
  // The phase reads its list once and a large workspace ahead in the loop can
  // take a minute. The claim reads the switch again.
  const before = state()!.lastRunDay;
  merge("workspaces/ws", { settings: { backfeedEnabled: false } });
  expect(await runBackfeed(live)).toBe(0);
  expect(swaps).toEqual([]);
  expect(state()!.lastRunDay).toBe(before);
});

test("a campaign that still stores a disconnected account is one line with the same person's connected account", async () => {
  // After a reconnect the tick sends both campaigns from the new row, under one
  // daily cap. Treating the old id as a second sender would hide every trade.
  accounts = [
    { id: "old", accountId: "li-1", status: "disconnected" },
    { id: "acc", accountId: "li-1", status: "connected" },
  ];
  merge("campaigns/good", { linkedInAccountId: "old" });
  expect(await runBackfeed(live)).toBe(6);
  expect(swaps.every((swap) => swap.sender === "acc")).toBe(true);
});

test("invites sent from an account whose record is gone are not counted as the account that sends today", async () => {
  // The good campaign's old account was deleted. The tick now sends its
  // waiting invites from the first connected account, another person. That
  // person's profile has not been tried on these leads, so nothing moves on
  // someone else's results.
  merge("campaigns/good", { linkedInAccountId: "gone" });
  const run = await runBackfeedForWorkspace(workspace, { nowMs: Date.now(), write: false, state: state() });
  const senders = new Set(run.invites.map((invite) => `${invite.path[0]} ${invite.path[2]}`));
  expect([...senders].sort()).toEqual(["acc weak", "none:gone good"]);
  expect(run.waiting.every((row) => row.senderId === "acc")).toBe(true);
  expect(run.moves).toEqual([]);
});

test("a lead only takes a slot its own campaign may send in", async () => {
  // The good campaign sends on weekdays from 9 to 18. A good lead moved into a
  // slot outside that would be re-planned by the tick and the slot wasted.
  merge("campaigns/good", { sendWindow: "business" });
  const nearSlots = queuedRows("weak-waiting").map(([, row]) => Date.parse(row.nextActionAt as string));
  const open = nearSlots.filter((slot) => isWithinSendWindow("business", "UTC", slot)).length;
  expect(open).toBeLessThan(6);
  expect(await runBackfeed(live)).toBe(open);
});

test("a lead counts its three weeks from the slot it first held, whatever has re-planned it since", async () => {
  const now = Date.now();
  // First moved 15 days ago: 6 more days is all these may be moved back, and
  // the good leads wait 10 days out.
  for (const [key, row] of queuedRows("weak-waiting")) {
    merge(key, {
      backfeedFirstSlot: iso(now - 15 * DAY),
      backfeed: { from: iso(now - 15 * DAY), to: row.nextActionAt, sender: "acc", at: iso(now - 15 * DAY) },
    });
  }
  expect(await runBackfeed(live)).toBe(0);

  // The tick re-planned them since (its marker no longer matches), or an undo
  // cleared the marker. Either way the lead has had its delay: starting the
  // three weeks over would let the same weak lead be pushed back for months.
  proven();
  for (const [key] of queuedRows("weak-waiting")) {
    merge(key, { backfeed: { from: iso(now - 15 * DAY), to: iso(now - DAY), sender: "acc", at: iso(now - 15 * DAY) } });
  }
  expect(await runBackfeed(live)).toBe(0);
  proven();
  for (const [key] of queuedRows("weak-waiting")) merge(key, { backfeed: undefined });
  expect(await runBackfeed(live)).toBe(0);

  // A lead Backfeed never moved has its three weeks ahead of it.
  proven();
  for (const [key, row] of queuedRows("weak-waiting")) {
    documents.set(key, { ...row, backfeedFirstSlot: undefined, backfeed: undefined });
  }
  expect(await runBackfeed(live)).toBe(6);
});

test("a lead with two waiting invites keeps both where they are", async () => {
  // The tick stops a lead's second invite once the first has gone out. Moved
  // ahead, that second invite would take a slot and then never be sent.
  const [twice] = treatedIds("good-waiting", 1);
  merge(`leads/${twice}`, { groupIds: ["group-good", "group-weak"] });
  addWaiting("second-invite", "weak", Date.now() + 30 * DAY, twice);
  expect(await runBackfeed(live)).toBe(5);
  expect(swaps.some((swap) => swap.promote === twice)).toBe(false);
});

test("one trade that fails does not lose the others or the record of them", async () => {
  swapFails = treatedIds("good-waiting", 3)[2];
  expect(await runBackfeed(live)).toBe(5);
  expect(state()).toMatchObject({ mode: "acting", movedLastRun: 5, movedTotal: 5 });
  expect(state()!.actingSince).toBeDefined();
  expect(state()!.lastError).toBeUndefined();
  expect(logs).toEqual(["Backfeed moved 5 invites ahead."]);
});

test("the comparison keeps counting from the first trade, not from each day's trades", async () => {
  const since = iso(Date.now() - 10 * DAY);
  proven({ mode: "acting", actingSince: since, movedTotal: 9 });
  expect(await runBackfeed(live)).toBe(6);
  expect(state()).toMatchObject({ actingSince: since, movedTotal: 15, movedLastRun: 6 });
});

test("reads leads and threads only for invites it will count, however old the workspace is", async () => {
  // Firestore bills each document. A year-old workspace has thousands of
  // finished invites the run has no use for.
  const expected = () => {
    const rows = [...documents].filter(([key]) => key.startsWith("campaignEnrollments/")).map(([, row]) => row);
    const counted = rows.filter((row) => Date.parse(row.connectionSentAt as string) > Date.now() - 150 * DAY);
    const waiting = rows.filter((row) => row.status === "queued");
    // Campaigns, every enrollment, the account, a lead per counted or waiting
    // invite, a thread per accepted invite, the sender's invite breaker.
    return 2 + rows.length + 1 + counted.length + waiting.length + counted.filter((row) => row.status === "connected").length + 1;
  };
  const before = await runBackfeedForWorkspace(workspace, { nowMs: Date.now(), write: false, state: state() });
  expect(before.reads).toBe(expected());
  for (let index = 0; index < 50; index += 1) {
    const sentAt = Date.now() - 200 * DAY;
    documents.set(`campaignEnrollments/ancient-${index}`, {
      workspaceId: "ws", leadId: `ancient-${index}`, campaignId: "good", currentStepIndex: 1, status: "connected",
      connectionSentAt: iso(sentAt), updatedAt: iso(sentAt), nextActionAt: iso(sentAt),
    });
  }
  const after = await runBackfeedForWorkspace(workspace, { nowMs: Date.now(), write: false, state: state() });
  expect(after.reads).toBe(before.reads + 50);
  expect(after.reads).toBe(expected());
});

test("moves nobody when the sender has no connected account, or when the block list cannot be read", async () => {
  accounts = [{ id: "acc", accountId: "li-1", status: "disconnected" }];
  expect(await runBackfeed(live)).toBe(0);
  expect(swaps).toEqual([]);

  // A run that cannot tell who is blocked in Settings must not guess. The
  // record stops saying "off" the moment the day is claimed: if a run dies
  // after trading, the tick must still know there may be invites to put back.
  documents.set("backfeedState/ws", { workspaceId: "ws", mode: "off", reason: "switched_off" });
  accounts = [{ id: "acc", accountId: "li-1", status: "connected" }];
  blockListFails = true;
  expect(await runBackfeed(live)).toBe(0);
  expect(swaps).toEqual([]);
  expect(state()).toMatchObject({ mode: "watching", lastError: "block list unreadable" });
  expect(logs).toEqual(["Backfeed run failed: block list unreadable"]);
  // The day stays claimed: a failing workspace is not read again every tick.
  blockListFails = false;
  expect(await runBackfeed(live)).toBe(0);
  expect(swaps).toEqual([]);
});

test("a failure before the first record exists still leaves one the workspace delete can find", async () => {
  // Deleting a workspace removes its Backfeed record by the workspaceId field.
  documents.delete("backfeedState/ws");
  transactionFails = true;
  expect(await runBackfeed(live)).toBe(0);
  expect(state()).toMatchObject({ workspaceId: "ws", lastError: "10 ABORTED: too much contention" });
});

test("stops itself and puts invites back when the leads it ranked did clearly worse than the rest", async () => {
  // Since it began trading, nobody in the ranked half accepted. Before that
  // it was the other way round, so only invites sent since may decide this.
  const since = Date.now() - 70 * DAY;
  seed((id, sentAt) => (sentAt >= since ? backfeedArm(id) === "control" : backfeedArm(id) === "treated"));
  proven({ mode: "acting", actingSince: iso(since), movedTotal: 9 });

  expect(await runBackfeed(live)).toBe(0);
  expect(swaps).toEqual([]);
  expect(restores).toEqual(["ws"]);
  // Put back only into slots each lead's campaign may send in.
  expect(windowCheck).toBeDefined();
  expect(state()).toMatchObject({ mode: "paused", reason: "worse_accepted", movedLastRun: 0, movedTotal: 9 });
  expect(logs).toEqual([
    "Backfeed paused itself: the half of the invites it ranks did worse than the half it leaves alone. 4 invites put back. Switch Backfeed off and on in Settings to start it again.",
  ]);
});

test("a put-back that fails does not lose the stop: the record says paused and the next day finishes the job", async () => {
  const since = Date.now() - 70 * DAY;
  seed((id, sentAt) => (sentAt >= since ? backfeedArm(id) === "control" : backfeedArm(id) === "treated"));
  proven({ mode: "acting", actingSince: iso(since), movedTotal: 9 });
  restoreFails = true;
  expect(await runBackfeed(live)).toBe(0);
  // Recorded as acting with an error instead, tomorrow's run would start the
  // proof over and could trade again with the harmful order still in place.
  expect(state()).toMatchObject({ mode: "paused", reason: "worse_accepted", restoreLeft: 1 });
  expect(state()!.lastError).toBeUndefined();

  restoreFails = false;
  merge("backfeedState/ws", { lastRunDay: "2000-01-01" });
  expect(await runBackfeed(live)).toBe(0);
  expect(restores).toEqual(["ws", "ws"]);
  expect(swaps).toEqual([]);
  expect(state()).toMatchObject({ mode: "paused", reason: "worse_accepted", restoreLeft: 0 });
});

test("stops itself over complaints alone, with acceptance unchanged and the scores still proven", async () => {
  // Every accepted lead of the ranked half wrote back to say no.
  const since = Date.now() - 70 * DAY;
  for (const [key, row] of [...documents]) {
    const id = key.split("/")[1];
    if (!key.startsWith("campaignEnrollments/") || row.status !== "connected") continue;
    if (Date.parse(row.connectionSentAt as string) < since || backfeedArm(id) !== "treated") continue;
    const at = iso(Date.parse(row.connectionSentAt as string) + DAY);
    documents.set(`conversations/ws-${id}`, {
      workspaceId: "ws", leadId: id, replyIntent: "negative", replyIntentAt: at,
      messages: [{ id: "m", direction: "inbound", senderName: "Lead", body: "no", createdAt: at }],
    });
  }
  proven({ mode: "acting", actingSince: iso(since), movedTotal: 9 });

  expect(await runBackfeed(live)).toBe(0);
  // Paused means no new trades, even though the scores would allow them.
  expect(swaps).toEqual([]);
  expect(restores).toEqual(["ws"]);
  expect(state()).toMatchObject({ mode: "paused", reason: "worse_negative" });
  expect(state()!.aucLow).toBeGreaterThan(0.5);
});

test("a workspace that is only watching, with no moved invite left, cannot stop itself: nothing of its doing is left to judge", async () => {
  // It traded for a while, went back to watching, and every invite it moved
  // has since gone out. The halves differ here, but by luck, not by Backfeed.
  const since = Date.now() - 70 * DAY;
  seed((id, sentAt) => (sentAt >= since ? backfeedArm(id) === "control" : undefined));
  proven({ mode: "watching", actingSince: iso(since), movedTotal: 9, arms: null });
  // One lead still carries the marker of a slot the tick has since re-planned.
  // That slot is the tick's doing now.
  merge(queuedRows("good-waiting")[0][0], {
    backfeed: { from: iso(Date.now() + 30 * DAY), to: iso(Date.now() - DAY), sender: "acc", at: iso(Date.now() - 9 * DAY) },
  });
  expect(await runBackfeed(live)).toBe(0);
  expect(restores).toEqual([]);
  expect(state()!.mode).toBe("watching");
  // This stretch of trading is over. The next one is compared from its own start.
  expect(state()!.actingSince).toBeUndefined();
  expect(state()!.arms).toBeNull();
});

test("while an invite it moved still waits, a watching workspace is still judged, and puts it back", async () => {
  const since = Date.now() - 70 * DAY;
  seed((id, sentAt) => (sentAt >= since ? backfeedArm(id) === "control" : undefined));
  proven({ mode: "watching", actingSince: iso(since), movedTotal: 9 });
  const [key, row] = queuedRows("good-waiting")[0];
  merge(key, { backfeed: { from: iso(Date.now() + 30 * DAY), to: row.nextActionAt, sender: "acc", at: iso(Date.now() - DAY) } });
  expect(await runBackfeed(live)).toBe(0);
  expect(restores).toEqual(["ws"]);
  expect(state()).toMatchObject({ mode: "paused", reason: "worse_accepted" });
});

test("a moved invite in a campaign the owner paused still waits at its Backfeed slot, so the workspace is still judged", async () => {
  // The undo counts this invite as moved. If the daily run did not, it would
  // close the comparison and skip a stop that is due, and the invite would go
  // out at its Backfeed slot the day the campaign is resumed.
  const since = Date.now() - 70 * DAY;
  seed((id, sentAt) => (sentAt >= since ? backfeedArm(id) === "control" : undefined));
  proven({ mode: "watching", actingSince: iso(since), movedTotal: 9 });
  const [key, row] = queuedRows("good-waiting")[0];
  merge(key, { backfeed: { from: iso(Date.now() + 30 * DAY), to: row.nextActionAt, sender: "acc", at: iso(Date.now() - DAY) } });
  merge("campaigns/good", { status: "paused" });
  expect(await runBackfeed(live)).toBe(0);
  expect(restores).toEqual(["ws"]);
  expect(state()).toMatchObject({ mode: "paused", reason: "worse_accepted" });
});

test("back to watching with a moved invite still waiting: the comparison stays open from the same start", async () => {
  // The halves are even here, so nothing stops. The stretch is not over until
  // the last invite Backfeed moved has gone out.
  const since = iso(Date.now() - 70 * DAY);
  proven({ mode: "watching", provenDays: 2, actingSince: since, movedTotal: 9 });
  const [key, row] = queuedRows("good-waiting")[0];
  merge(key, { backfeed: { from: iso(Date.now() + 30 * DAY), to: row.nextActionAt, sender: "acc", at: iso(Date.now() - DAY) } });
  expect(await runBackfeed(live)).toBe(0);
  expect(restores).toEqual([]);
  expect(state()).toMatchObject({ mode: "watching", reason: "proving", actingSince: since });
  expect(requestedDocs.has("conversations/ws-good-old-0")).toBe(true);
  expect(state()!.arms!.treated.invites).toBeGreaterThan(50);
});

test("a lead record of another workspace is never used, whatever an invite points at", async () => {
  const [stray] = treatedIds("good-waiting", 1);
  merge(`leads/${stray}`, { workspaceId: "someone-else" });
  expect(await runBackfeed(live)).toBe(5);
  expect(swaps.some((swap) => swap.promote === stray)).toBe(false);
});

test("once stopped it stays stopped, day after day, until the owner switches it off and on again", async () => {
  proven({ mode: "paused", reason: "worse_accepted", lastRunDay: "2000-01-01", movedTotal: 9, lastError: "old failure" });
  expect(await runBackfeed(live)).toBe(0);
  expect(swaps).toEqual([]);
  expect(restores).toEqual([]);
  expect(state()).toMatchObject({ mode: "paused", reason: "worse_accepted" });

  // Some invites could not be put back when it stopped: the next day's run
  // finishes that, by the same send-window rule, and does nothing else.
  merge("backfeedState/ws", { restoreLeft: 2, lastRunDay: "2000-01-01" });
  expect(await runBackfeed(live)).toBe(0);
  expect(restores).toEqual(["ws"]);
  expect(windowCheck).toBeDefined();
  expect(state()).toMatchObject({ mode: "paused", restoreLeft: 0 });
  // The put-back is done, so the old failure no longer hides why it stopped.
  expect(state()!.lastError).toBeUndefined();
  restores.length = 0;

  // Off: the record says so and forgets the proof, the comparison and any old
  // failure. On: a fresh start, which has to prove itself again.
  switchOff();
  await undoBackfeed("ws");
  expect(state()).toMatchObject({ mode: "off", reason: "switched_off" });
  expect(state()!.lastRunDay).toBeUndefined();
  expect(state()!.provenDays).toBeUndefined();
  expect(state()!.lastError).toBeUndefined();
  enabled = [workspace];
  merge("workspaces/ws", { settings: workspace.settings });
  expect(await runBackfeed(live)).toBe(0);
  expect(state()).toMatchObject({ mode: "watching", reason: "proving", provenDays: 1 });
});

test("a workspace that switched it off gets its invites back on the next tick, once", async () => {
  // The off switch does this itself. The tick is the retry for when that failed.
  proven({ mode: "acting", actingSince: iso(Date.now() - DAY), lastRunDay: "2000-01-01", movedTotal: 6 });
  switchOff();
  expect(await runBackfeed(live)).toBe(0);
  expect(restores).toEqual(["ws"]);
  expect(state()).toMatchObject({ mode: "off", reason: "switched_off", restoreLeft: 0 });
  expect(state()!.actingSince).toBeUndefined();
  expect(logs).toEqual(["Backfeed put 4 invites back."]);

  // From here on the tick has nothing to do for this workspace: no queue
  // scan, and no read of its record beyond the list the tick already has.
  stateReads = 0;
  await runBackfeed(live);
  expect(restores).toEqual(["ws"]);
  expect(stateReads).toBe(0);
  // An assistant that sends the off setting again with every settings change
  // must not pay for a read of the whole queue each time.
  expect(await undoBackfeed("ws")).toBe(0);
  expect(restores).toEqual(["ws"]);
});

test("an undo that could not finish is tried again, even though the record already says off", async () => {
  proven({ mode: "off", reason: "switched_off", restoreLeft: 2 });
  await undoBackfeed("ws");
  expect(restores).toEqual(["ws"]);
});

test("a persistent undo conflict backs off instead of reading the whole queue every tick", async () => {
  switchOff();
  restoreLeft = 2;
  await undoBackfeed("ws");
  expect(state()!.restoreLeft).toBe(2);
  expect(Date.parse(state()!.restoreRetryAt!)).toBeLessThanOrEqual(Date.now() + 10 * 60_000);
  await runBackfeed(live);
  expect(restores).toHaveLength(1);
  merge("backfeedState/ws", { restoreRetryAt: iso(Date.now() - 1) });
  await runBackfeed(live);
  expect(restores).toHaveLength(2);
  expect(Date.parse(state()!.restoreRetryAt!)).toBeGreaterThan(Date.now() + 5 * HOUR);
  await runBackfeed(live);
  expect(restores).toHaveLength(2);
  restoreLeft = 0;
  merge("backfeedState/ws", { restoreRetryAt: iso(Date.now() - 1) });
  await runBackfeed(live);
  expect(state()!.restoreRetryAt).toBeUndefined();
  expect(state()!.restoreLeft).toBe(0);
  expect(restores).toHaveLength(3);
});

test("switching off a workspace Backfeed never ran in reads and writes nothing", async () => {
  documents.delete("backfeedState/ws");
  expect(await undoBackfeed("ws")).toBe(0);
  expect(restores).toEqual([]);
  expect(state()).toBeUndefined();
});

test("a run that died after trading still gets undone: the tick does not trust the stored totals", async () => {
  // The day was claimed and slots were traded, then the process died before
  // the record was written. All that is stored is the claim.
  documents.set("backfeedState/ws", { workspaceId: "ws", mode: "watching", lastRunDay: "2000-01-01" });
  switchOff();
  await runBackfeed(live);
  expect(restores).toEqual(["ws"]);
});

test("the undo only puts a lead back at a time its campaign may send, in the lead's own time zone", async () => {
  // Without this an undo hands a lead a slot outside its window, and the tick
  // then plans it a new time at the end of the line.
  merge("campaigns/good", { sendWindow: "business" });
  merge("workspaces/ws", { timezone: "America/New_York" });
  const [inIndia, noPlace] = treatedIds("good-waiting", 2);
  merge(`leads/${inIndia}`, { location: "Bengaluru, Karnataka, India" });
  proven({ mode: "acting" });
  switchOff();
  await undoBackfeed("ws");
  const [weak] = treatedIds("weak-waiting", 1);
  const canTake = await windowCheck!([
    { id: "a", campaignId: "good", leadId: inIndia },
    { id: "b", campaignId: "good", leadId: noPlace },
    { id: "c", campaignId: "weak", leadId: weak },
  ]);
  // Wednesday 16 December 2026, 05:00 UTC: 10:30 in India, midnight in New York.
  const morningInIndia = "2026-12-16T05:00:00.000Z";
  // 21:00 UTC: 16:00 in New York, 02:30 the next night in India.
  const afternoonInNewYork = "2026-12-16T21:00:00.000Z";
  expect([canTake("a", morningInIndia), canTake("a", afternoonInNewYork)]).toEqual([true, false]);
  // A lead with no known place is sent in the workspace's time zone.
  expect([canTake("b", morningInIndia), canTake("b", afternoonInNewYork)]).toEqual([false, true]);
  // A campaign that sends at any hour takes any slot.
  expect([canTake("c", morningInIndia), canTake("c", afternoonInNewYork)]).toEqual([true, true]);
});
