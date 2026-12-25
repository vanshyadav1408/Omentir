import { beforeEach, expect, mock, test } from "bun:test";
import { buildExclusionKeys } from "../exclusions";
import { backfeedArm, backfeedChance, type BackfeedState } from "./backfeed";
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
let resultsFail = false;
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
type Snapshot = {
  id: string; ref: Reference; exists: boolean; data: () => Document | undefined; get: (field: string) => unknown;
};
type Reference = {
  key: string; get: () => Promise<Snapshot>; delete: () => Promise<void>;
  set: (patch: Document) => Promise<void>; update: (patch: Document) => Promise<void>;
};
const snapshot = (key: string): Snapshot => {
  const data = documents.get(key);
  return {
    id: key.split("/")[1], ref: reference(key), exists: Boolean(data), data: () => data, get: (field: string) => data?.[field],
  };
};
const reference = (key: string): Reference => ({
  key,
  get: async () => {
    if (key.startsWith("backfeedState/")) stateReads += 1;
    return snapshot(key);
  },
  set: async (patch: Document) => {
    if (resultsFail && key.startsWith("backfeedResults/")) throw new Error("14 UNAVAILABLE");
    merge(key, patch);
  },
  update: async (patch: Document) => merge(key, patch),
  delete: async () => void documents.delete(key),
});
function query(name: string, filters: [string, string, unknown][], limit = Infinity) {
  const matches = () => [...documents.keys()]
    .filter((key) => key.startsWith(`${name}/`) && filters.every(([field, op, value]) => {
      const actual = documents.get(key)![field] as string;
      if (op === "in") return (value as string[]).includes(actual);
      if (op === "array-contains") return actual?.includes(value as string);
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
      return { docs, size: docs.length, empty: !docs.length };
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
    batch: () => ({
      delete: (ref: { key: string }) => documents.delete(ref.key),
      update: (ref: { key: string }, patch: Document) => merge(ref.key, patch),
      commit: async () => undefined,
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
// Invites the account has sent, by workspace-local day.
let usage: Record<string, { invites: number }>;
// Agents that still exist.
let agents: { id: string; status: string }[];
let accounts: { id: string; accountId: string; status: string; displayName?: string }[];
let windowCheck: WindowCheck | undefined;
// The leads of each trade, the one that goes ahead first.
const swaps: { ids: string[]; sender: string }[] = [];
const restores: string[] = [];
const logs: string[] = [];
const data = await import("./data");
mock.module("./data", () => ({
  ...data,
  claimSystemTask: async () => true,
  listBackfeedWorkspaces: async () => enabled,
  listOwnerLinkedInAccountRows: async () => accounts,
  listLinkedInAccounts: async () => accounts.filter((account) => account.status === "connected"),
  listAgents: async () => agents,
  getInviteCooldown: async () => null,
  getDailyQuotaUsage: async () => usage,
  logAutomationRun: async (run: { message: string }) => {
    logs.push(run.message);
  },
  swapBackfeedSlots: async (input: { sender: string; rows: { id: string }[] }) => {
    if (input.rows[0].id === swapFails) throw new Error("10 ABORTED: too much contention");
    swaps.push({ ids: input.rows.map((row) => row.id), sender: input.sender });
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
const { loadResults, RESULT_PERIOD_MS } = await import("./backfeed-results");
const { runBackfeed, runBackfeedForWorkspace, undoBackfeed } = await import("./backfeed-run");
const { outreachCampaignKey, outreachLeadKey } = await import("./outreach-events");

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

// Enrollment ids on the side Backfeed may rank.
function treatedIds(prefix: string, count: number) {
  const ids: string[] = [];
  for (let index = 0; ids.length < count; index += 1) {
    if (index >= 10_000) throw new Error("backfeedArm never returned treated");
    if (backfeedArm(`${prefix}-${index}`) === "treated") ids.push(`${prefix}-${index}`);
  }
  return ids;
}

// What tells the two campaigns' leads apart: one's were imported, the other's
// were found by a search. Neither has a head start, so only results count.
const foundBy = (campaign: string) => ({
  signalType: "profile_search", signalSource: "",
  leadReason: campaign === "good" ? "Imported by the user from CSV" : "",
});

// Fourteen weeks of answered invites from one LinkedIn account. The "good"
// campaign's leads accept three times in five and half of those talk, the
// "weak" campaign's accept three times in twenty and never talk. `accepts` can
// overrule who accepts, and then nobody talks.
function seedHistory(accepts?: (id: string, sentAt: number) => boolean | undefined, now = Date.now()) {
  for (let day = 0; day < 98; day += 1) {
    for (let slot = 0; slot < 12; slot += 1) {
      const campaign = slot % 2 === 0 ? "good" : "weak";
      const index = day * 6 + Math.floor(slot / 2);
      const id = `${campaign}-old-${index}`;
      const sentAt = now - (125 - day) * DAY + slot * HOUR;
      const accepted = accepts?.(id, sentAt) ?? (campaign === "good" ? index % 5 < 3 : index % 20 < 3);
      const talked = accepted && !accepts && campaign === "good" && index % 2 === 0;
      documents.set(`campaignEnrollments/${id}`, {
        workspaceId: "ws", leadId: id, campaignId: campaign, currentStepIndex: 1,
        status: accepted ? "connected" : "stopped",
        connectionSentAt: iso(sentAt), updatedAt: iso(sentAt + 21 * DAY), nextActionAt: iso(sentAt + 21 * DAY),
      });
      documents.set(`leads/${id}`, {
        workspaceId: "ws", outreachStatus: talked ? "replied" : accepted ? "connected" : "invited", ...foundBy(campaign),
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
    workspaceId: "ws", outreachStatus: "new", ...foundBy(campaign),
    groupIds: [`group-${campaign}`], name: "Grace Hopper", linkedInUrl: `https://www.linkedin.com/in/${id}`,
  });
}

// What yesterday's run left behind.
const ranYesterday = (extra: Partial<BackfeedState> = {}) =>
  documents.set("backfeedState/ws", {
    workspaceId: "ws", mode: "watching", reason: "nothing_to_move",
    lastRunDay: localDayAndHour("UTC", Date.now() - DAY).day, ...extra,
  });

function switchOff() {
  enabled = [];
  merge("workspaces/ws", { settings: { backfeedEnabled: false } });
}

// One workspace with Backfeed on. Weak leads hold the next invites, good leads
// wait ten days and more out: inside the three weeks a lead may be moved back.
function seed(accepts?: Parameters<typeof seedHistory>[0], now = Date.now()) {
  documents.clear();
  documents.set("workspaces/ws", { timezone: "UTC", settings: { backfeedEnabled: true, dailyInviteLimit: 3 } });
  for (const campaign of ["good", "weak"]) {
    documents.set(`campaigns/${campaign}`, {
      workspaceId: "ws", name: campaign, status: "active", steps: [{ type: "connect" }, { type: "message" }],
      groupId: `group-${campaign}`, sendWindow: "always", linkedInAccountId: "acc",
    });
  }
  seedHistory(accepts, now);
  // Never more than the three a day this workspace may send.
  treatedIds("weak-waiting", 6).forEach((id, index) => addWaiting(id, "weak", now + (3 + index * 9) * HOUR));
  treatedIds("good-waiting", 6).forEach((id, index) => addWaiting(id, "good", now + (10 + index) * DAY));
  ranYesterday();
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
  resultsFail = false;
  enabled = [workspace];
  planActive = true;
  blockListFails = false;
  swapFails = undefined;
  usage = {};
  agents = [];
  windowCheck = undefined;
  accounts = [{ id: "acc", accountId: "li-1", status: "connected" }];
  seed();
});

test("trades once a day: the good leads take the next slots, and a second tick that day changes nothing", async () => {
  expect(await runBackfeed(live)).toBe(6);
  expect(requestedDocs.has("conversations/ws-good-old-0")).toBe(true);
  expect(swaps.every((swap) => swap.ids[0].startsWith("good-waiting") && swap.ids[1].startsWith("weak-waiting"))).toBe(true);
  expect(new Set(swaps.map((swap) => swap.ids[0])).size).toBe(6);
  expect(swaps[0].sender).toBe("acc");
  expect(state()).toMatchObject({ mode: "acting", reason: "ranking", movedLastRun: 6, movedTotal: 6, waiting: 12, counted: 1176 });
  // What it learned is there for Backfeed Data, the better kind first.
  expect(state()!.kinds!.map((item) => [item.kind, item.invites])).toEqual([["csv", 588], ["search", 588]]);
  // The two sides are compared from the first trade on.
  expect(state()!.actingSince).toBeDefined();
  expect(logs).toEqual(["Backfeed moved 6 invites ahead."]);

  // The claim, budget, message results and result are durable. The next tick
  // should spend nothing more.
  expect(transactions).toBe(4);
  expect(await runBackfeed(live)).toBe(0);
  expect(swaps.length).toBe(6);
  expect(transactions).toBe(4);
});

function seedMessages() {
  const at = iso(Date.now() - 10 * DAY);
  for (let i = 0; i < 60; i++) {
    const leadKey = String(i);
    const base = { at, workspaceId: "ws", leadKey, senderKey: "account" };
    documents.set(`outreachEvents/send-${i}`, {
      ...base, kind: "outbound", source: "sequence_ai", messageKey: "send-" + i,
      priorSends: 0, priorReplies: 0, styles: { message: 1, short: i < 30, question: i % 2 === 0 },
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

test("the first daily run learns from messages and invites alike, and switching off clears what it learned", async () => {
  documents.delete("backfeedState/ws");
  seedMessages();
  // No warm-up: what is known already is enough to put these leads in order.
  expect(await runBackfeed(live)).toBe(6);
  expect(state()).toMatchObject({
    mode: "acting", messageHours: [],
    messageTrials: [{ message: 1, style: "short", changed: { sent: 30, answered: 15 } }, { message: 1, style: "question" }],
  });
  expect(state()!.messageTrials![0].chance).toBeGreaterThan(0.8);
  const spent = documents.get("automationLocks/backfeed-reads-ranking")!.used;
  expect(await runBackfeed(live)).toBe(0);
  expect(documents.get("automationLocks/backfeed-reads-ranking")!.used).toBe(spent);
  switchOff();
  await undoBackfeed("ws");
  expect(state()!.messageTrials).toBeUndefined();
  expect(state()!.messageHours).toBeUndefined();
  expect(state()!.kinds).toBeUndefined();
});

test("a day on which the ranking fails still counts for the messages", async () => {
  ranYesterday();
  seedMessages();
  blockListFails = true;
  expect(await runBackfeed(live)).toBe(0);
  expect(state()!.lastError).toContain("block list unreadable");
  expect(state()!.messageTrials).toHaveLength(2);
  expect(state()!.runId).toBeUndefined();
});

test("message history that cannot be read leaves yesterday's shares and the invite order alone", async () => {
  const messageTrials = [{ message: 1, style: "short", chance: 0.8 }] as BackfeedState["messageTrials"];
  ranYesterday({ messageTrials });
  seedMessages();
  documents.set("automationLocks/backfeed-reads-ranking", { day: iso(Date.now()).slice(0, 10), used: 1e9 });
  await runBackfeed(live);
  expect(state()!.messageError).toContain("read limit");
  expect(state()!.messageTrials).toEqual(messageTrials);
});

test("two server processes on the same tick: the one that claims the day second does nothing", async () => {
  // Both listed the records before either claimed. The claim is a transaction
  // that reads the day again, so one workspace is never traded twice in a day.
  afterStateList = () => merge("backfeedState/ws", { lastRunDay: localDayAndHour("UTC").day });
  expect(await runBackfeed(live)).toBe(0);
  expect(swaps).toEqual([]);
  expect(transactions).toBe(1);
});

test("leaves the queue alone when the two kinds do equally well, and says it found nothing to move", async () => {
  // Same volumes, but which invite is accepted has nothing to do with its kind.
  seed((id) => Number(id.split("-").pop()) % 4 === 0);
  expect(await runBackfeed(live)).toBe(0);
  expect(swaps).toEqual([]);
  expect(state()).toMatchObject({ mode: "watching", reason: "nothing_to_move", movedTotal: 0, arms: null });
  expect(state()!.actingSince).toBeUndefined();
  expect(logs).toEqual([]);
});

test("a waiting lead who commented last week is not moved back, even where commenters did badly", async () => {
  // The reason to write to this person would be gone by the later slot.
  for (const [key] of [...documents]) {
    if (!key.startsWith("leads/weak-old")) continue;
    const sentAt = Date.parse(documents.get(key.replace("leads/", "campaignEnrollments/"))!.connectionSentAt as string);
    merge(key, { signalType: "post_comment", signalObservedAt: iso(sentAt - DAY) });
  }
  const [commenter] = treatedIds("weak-waiting", 1);
  merge(`leads/${commenter}`, { signalType: "post_comment", signalObservedAt: iso(Date.now() - 7 * DAY) });
  expect(await runBackfeed(live)).toBe(5);
  expect(swaps.flatMap((swap) => swap.ids)).not.toContain(commenter);
});

test("invites of a paused or deleted agent still teach, while its waiting ones keep their place", async () => {
  // What people answered does not change because the agent was stopped later.
  for (const [key] of [...documents]) {
    if (key.startsWith("leads/good")) merge(key, { sourceAgentId: Number(key.split("-").pop()) % 2 ? "paused" : "deleted" });
  }
  agents = [{ id: "paused", status: "paused" }];
  const run = await runBackfeedForWorkspace(workspace, { nowMs: Date.now(), write: false, state: state() });
  expect(run.invites.length).toBe(1176);
  expect([...run.held.keys()].sort()).toEqual(["agent deleted", "agent paused"]);
  expect(run.moves).toEqual([]);
});

test("a day that is already full gives its places to nobody: the tick would plan those invites again", async () => {
  // Wednesday 16 December 2026, 06:00 UTC. The first two weak leads wait today.
  const nowMs = Date.parse("2026-12-16T06:00:00.000Z");
  seed(undefined, nowMs);
  const preview = () => runBackfeedForWorkspace(workspace, { nowMs, write: false, state: { mode: "watching" } });
  expect((await preview()).moves.length).toBe(6);
  usage = { "2026-12-16": { invites: 3 } };
  const full = await preview();
  expect(full.held.get("more planned that day than the limit")).toBe(2);
  expect(full.moves.length).toBe(4);
});

test("a waiting invite whose time cannot be read is not a slot", async () => {
  addWaiting("undated", "good", Date.now());
  merge("campaignEnrollments/undated", { nextActionAt: "invalid" });
  expect(await runBackfeed(live)).toBe(6);
  expect(state()).toMatchObject({ waiting: 12 });
  expect(swaps.flatMap((swap) => swap.ids)).not.toContain("undated");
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

test("a preview does not trade on a day that is done, while paused, or with the switch off", async () => {
  const nowMs = Date.now();
  const preview = (extra: Partial<BackfeedState>, ws = workspace) =>
    runBackfeedForWorkspace(ws, { nowMs, write: false, state: { ...state(), ...extra } });
  const today = await preview({ lastRunDay: localDayAndHour("UTC", nowMs).day });
  expect(today).toMatchObject({ mode: "watching", moves: [] });
  expect(today.skipped).toContain("already claimed");
  const paused = await preview({ mode: "paused", reason: "worse_negative" });
  expect(paused).toMatchObject({ mode: "paused", reason: "worse_negative", moves: [] });
  const off = await preview({}, { ...workspace, settings: { ...workspace.settings, backfeedEnabled: false } } as Workspace);
  expect(off.skipped).toContain("off");
  expect(off.moves).toEqual([]);
  expect(transactions).toBe(0);
});

test("a missed, failed or interrupted day does not hold up the next one", async () => {
  for (const previous of [
    { lastRunDay: localDayAndHour("UTC", Date.now() - 7 * DAY).day },
    { lastRunDay: undefined },
    { lastError: "read failed" },
    { runId: "crashed-before-saving" },
  ]) {
    ranYesterday(previous);
    expect(await runBackfeed(live)).toBe(6);
    expect(state()!.mode).toBe("acting");
    expect(state()!.runId).toBeUndefined();
    expect(state()!.lastError).toBeUndefined();
  }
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
  // person's profile has not been tried on these leads, so someone else's
  // results count for far less than their own would.
  merge("campaigns/good", { linkedInAccountId: "gone" });
  const run = await runBackfeedForWorkspace(workspace, { nowMs: Date.now(), write: false, state: state() });
  const senders = new Set(run.invites.map((invite) => `${invite.path[0]} ${invite.path[1]}`));
  expect([...senders].sort()).toEqual(["acc search", "none:gone csv"]);
  expect(run.waiting.every((row) => row.senderId === "acc")).toBe(true);
  const chance = (sender: string) => backfeedChance(run.model, [sender, "csv"]).mean;
  expect(chance("acc")).toBeLessThan(chance("none:gone") / 3);
});

test("a lead only takes a slot its own campaign may send in", async () => {
  // The good campaign sends on weekdays from 9 to 18. A good lead moved into a
  // slot outside that would be re-planned by the tick and the slot wasted.
  // Wednesday 16 December 2026, 06:00 UTC: the next slots are at 09:00, 18:00,
  // 03:00, 12:00, 21:00 and 06:00.
  const nowMs = Date.parse("2026-12-16T06:00:00.000Z");
  seed(undefined, nowMs);
  merge("campaigns/good", { sendWindow: "business" });
  const run = await runBackfeedForWorkspace(workspace, { nowMs, write: false, state: { mode: "watching" } });
  const taken = run.moves.map((move) => move.rows[1].slotAt).sort();
  const open = queuedRows("weak-waiting")
    .map(([, row]) => Date.parse(row.nextActionAt as string))
    .filter((slot) => isWithinSendWindow("business", "UTC", slot));
  expect(taken).toEqual(open);
  expect(open.length).toBeGreaterThan(0);
  expect(open.length).toBeLessThan(6);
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
  ranYesterday();
  for (const [key] of queuedRows("weak-waiting")) {
    merge(key, { backfeed: { from: iso(now - 15 * DAY), to: iso(now - DAY), sender: "acc", at: iso(now - 15 * DAY) } });
  }
  expect(await runBackfeed(live)).toBe(0);
  ranYesterday();
  for (const [key] of queuedRows("weak-waiting")) merge(key, { backfeed: undefined });
  expect(await runBackfeed(live)).toBe(0);

  // A lead Backfeed never moved has its three weeks ahead of it.
  ranYesterday();
  for (const [key, row] of queuedRows("weak-waiting")) {
    documents.set(key, { ...row, backfeedFirstSlot: undefined, backfeed: undefined });
  }
  expect(await runBackfeed(live)).toBe(6);
});

test("a lead that joined a line of months may be moved back as long again as it was going to wait", async () => {
  // The same leads as above, 15 days after their first slot. These were going
  // to wait 40 days for it, so three weeks are not all they have.
  const now = Date.now();
  for (const [key] of queuedRows("weak-waiting")) {
    merge(key, { backfeedFirstSlot: iso(now - 15 * DAY), createdAt: iso(now - 55 * DAY) });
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
  expect(swaps.some((swap) => swap.ids.includes(twice))).toBe(false);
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
  ranYesterday({ mode: "acting", actingSince: since, movedTotal: 9 });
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
    // invite, a thread per accepted invite, the sender's invite breaker
    // and what it sent today, for the workspace and for itself.
    return 2 + rows.length + 1 + counted.length + waiting.length + counted.filter((row) => row.status === "connected").length + 3;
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
  // Since it began trading, nobody on the ranked side accepted. Before that
  // it was the other way round, so only invites sent since may decide this.
  const since = Date.now() - 70 * DAY;
  seed((id, sentAt) => (sentAt >= since ? backfeedArm(id) === "control" : backfeedArm(id) === "treated"));
  ranYesterday({ mode: "acting", actingSince: iso(since), movedTotal: 9 });

  expect(await runBackfeed(live)).toBe(0);
  expect(swaps).toEqual([]);
  expect(restores).toEqual(["ws"]);
  // Put back only into slots each lead's campaign may send in.
  expect(windowCheck).toBeDefined();
  expect(state()).toMatchObject({ mode: "paused", reason: "worse_accepted", movedLastRun: 0, movedTotal: 9 });
  expect(logs).toEqual([
    "Backfeed stopped moving invites: the ones it ranks did worse than the ones it leaves alone. 4 invites put back. Switch Backfeed off and on in Settings to start it again.",
  ]);
});

test("a put-back that fails does not lose the stop: the record says paused and the next day finishes the job", async () => {
  const since = Date.now() - 70 * DAY;
  seed((id, sentAt) => (sentAt >= since ? backfeedArm(id) === "control" : backfeedArm(id) === "treated"));
  ranYesterday({ mode: "acting", actingSince: iso(since), movedTotal: 9 });
  restoreFails = true;
  expect(await runBackfeed(live)).toBe(0);
  // Recorded as acting with an error instead, tomorrow's run
  // could trade again with the harmful order still in place.
  expect(state()).toMatchObject({ mode: "paused", reason: "worse_accepted", restoreLeft: 1 });
  expect(state()!.lastError).toBeUndefined();

  restoreFails = false;
  merge("backfeedState/ws", { lastRunDay: "2000-01-01" });
  expect(await runBackfeed(live)).toBe(0);
  expect(restores).toEqual(["ws", "ws"]);
  expect(swaps).toEqual([]);
  expect(state()).toMatchObject({ mode: "paused", reason: "worse_accepted", restoreLeft: 0 });
});

test("stops itself over complaints alone, with acceptance unchanged", async () => {
  // Every accepted lead on the ranked side wrote back to say no.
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
  ranYesterday({ mode: "acting", actingSince: iso(since), movedTotal: 9 });

  expect(await runBackfeed(live)).toBe(0);
  // Paused means no new trades, even though the ranking would make some.
  expect(swaps).toEqual([]);
  expect(restores).toEqual(["ws"]);
  expect(state()).toMatchObject({ mode: "paused", reason: "worse_negative" });
});

test("a workspace that has traded is judged every day, also on one with nothing to move", async () => {
  // The invites it moved keep going out and being answered after the last trade.
  const since = iso(Date.now() - 70 * DAY);
  for (const [key] of [...queuedRows("weak-waiting"), ...queuedRows("good-waiting")]) documents.delete(key);
  ranYesterday({ mode: "acting", actingSince: since, movedTotal: 9 });
  expect(await runBackfeed(live)).toBe(0);
  expect(restores).toEqual([]);
  expect(state()).toMatchObject({ mode: "acting", reason: "ranking", actingSince: since, movedTotal: 9 });
  // Both sides count only what was sent since and is three weeks old, and one
  // lead in five is on the side it leaves alone.
  const { treated, control } = state()!.arms!;
  expect(treated.invites + control.invites).toBeGreaterThan(450);
  expect(treated.invites).toBeGreaterThan(control.invites * 3);
});

test("a comparison older than the invites it can load ends, and its last result stays on record", async () => {
  // The first weeks are gone from the data, and the ranked side sent its best
  // leads then. Judged without them it would stop itself for nothing.
  seed((id) => backfeedArm(id) === "control");
  const arms = { treated: { invites: 80 }, control: { invites: 60 }, sure: 0.9, worse: "" } as BackfeedState["arms"];
  ranYesterday({ mode: "acting", actingSince: iso(Date.now() - 151 * DAY), movedTotal: 9, arms });
  await runBackfeed(live);
  expect(restores).toEqual([]);
  expect(state()).toMatchObject({ mode: "acting", arms: arms! });
});

test("a lead record of another workspace is never used, whatever an invite points at", async () => {
  const [stray] = treatedIds("good-waiting", 1);
  merge(`leads/${stray}`, { workspaceId: "someone-else" });
  expect(await runBackfeed(live)).toBe(5);
  expect(swaps.some((swap) => swap.ids.includes(stray))).toBe(false);
});

test("once stopped it stays stopped, day after day, until the owner switches it off and on again", async () => {
  ranYesterday({ mode: "paused", reason: "worse_accepted", lastRunDay: "2000-01-01", movedTotal: 9, lastError: "old failure" });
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

  // Off: the record says so and forgets the comparison and any old failure.
  // On: a fresh start, compared from its own first trade.
  switchOff();
  await undoBackfeed("ws");
  expect(state()).toMatchObject({ mode: "off", reason: "switched_off" });
  expect(state()!.lastRunDay).toBeUndefined();
  expect(state()!.actingSince).toBeUndefined();
  expect(state()!.arms).toBeNull();
  expect(state()!.lastError).toBeUndefined();
  enabled = [workspace];
  merge("workspaces/ws", { settings: workspace.settings });
  expect(await runBackfeed(live)).toBe(6);
  expect(state()).toMatchObject({ mode: "acting", reason: "ranking" });
  expect(Date.parse(state()!.actingSince!)).toBeGreaterThan(Date.now() - 60_000);
});

test("a workspace that switched it off gets its invites back on the next tick, once", async () => {
  // The off switch does this itself. The tick is the retry for when that failed.
  ranYesterday({ mode: "acting", actingSince: iso(Date.now() - DAY), lastRunDay: "2000-01-01", movedTotal: 6 });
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
  ranYesterday({ mode: "off", reason: "switched_off", restoreLeft: 2 });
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
  ranYesterday({ mode: "acting" });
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

// What is left of a deleted agent (./backfeed-results.ts). The delete itself is
// the app's own, on the same fake database.

const results = () => [...documents].filter(([key]) => key.startsWith("backfeedResults/"));
const resultsOf = (campaign: string) =>
  documents.get(`backfeedResults/${outreachCampaignKey("ws", campaign)}`) as Record<"invites" | "sends", { count: number }[]>;
const total = (rows: { count: number }[]) => rows.reduce((sum, { count }) => sum + count, 0);

// Two agents, one for each kind of lead. The good one also sent the messages.
function seedAgents() {
  agents = ["good", "weak"].map((name) => ({ id: `agent-${name}`, status: "active" }));
  for (const name of ["good", "weak"]) {
    documents.set(`agents/agent-${name}`, { id: `agent-${name}`, workspaceId: "ws", targetGroupId: `group-${name}`, status: "active" });
    documents.set(`groups/group-${name}`, { id: `group-${name}`, workspaceId: "ws" });
    merge(`campaigns/${name}`, { id: name });
  }
  for (const [key] of [...documents]) {
    const [collection, id] = key.split("/");
    if (collection === "leads") merge(key, { id, sourceAgentId: `agent-${id.split("-")[0]}` });
  }
  seedMessages();
  for (const [key, event] of [...documents]) {
    if (!key.startsWith("outreachEvents/")) continue;
    merge(key, {
      leadKey: outreachLeadKey("ws", `good-old-${event.leadKey}`), campaignKey: outreachCampaignKey("ws", "good"),
    });
  }
}

async function deleteGoodAgent() {
  await data.deleteAgent("ws", "agent-good");
  agents = agents.filter(({ id }) => id !== "agent-good");
  const left = [...documents.keys()].filter((key) => !key.startsWith("backfeedResults/") && key.includes("good"));
  expect(left).toEqual([]);
  expect([...documents.keys()].filter((key) => key.startsWith("outreachEvents/"))).toEqual([]);
}

const nextDay = () => {
  swaps.length = 0;
  merge("backfeedState/ws", { lastRunDay: localDayAndHour("UTC", Date.now() - DAY).day });
  return runBackfeed(live);
};

test("a new agent starts from what a deleted one learned, about leads and about messages", async () => {
  seedAgents();
  await runBackfeed(live);
  const before = state()!;
  expect(before.messageTrials).toHaveLength(2);
  await deleteGoodAgent();

  // Another agent for the same kind of people, with leads it has yet to invite.
  documents.set("campaigns/new", { ...documents.get("campaigns/weak"), id: "new", groupId: "group-new" });
  treatedIds("new-waiting", 6).forEach((id, index) => {
    addWaiting(id, "new", Date.now() + (10 + index) * DAY);
    merge(`leads/${id}`, foundBy("good"));
  });
  expect(await nextDay()).toBe(6);
  expect(swaps.every(({ ids }) => ids[0].startsWith("new-waiting") && ids[1].startsWith("weak-waiting"))).toBe(true);

  const after = state()!;
  expect(after).toMatchObject({ counted: 1176, accepted: before.accepted, messageTrials: before.messageTrials });
  after.kinds!.forEach((kind, index) => {
    const { chance, ...counts } = before.kinds![index];
    expect(kind).toMatchObject(counts);
    expect(kind.chance).toBeCloseTo(chance, 6);
  });
});

test("a campaign that still has its rows is counted from those alone, however many days run", async () => {
  seedAgents();
  await runBackfeed(live);
  const first = state()!;
  const read = documents.get("automationLocks/backfeed-reads-ranking")!.used as number;
  await nextDay();
  expect(state()).toMatchObject({ counted: 1176, kinds: first.kinds, messageTrials: first.messageTrials });
  expect(results().length).toBe(2);
  // Reading the two saved records is paid from the same daily allowance.
  expect(documents.get("automationLocks/backfeed-reads-ranking")!.used).toBe(read * 2 + 2);
});

test("only counts are saved: nothing that names, links to or dates a person", async () => {
  seedAgents();
  // Two invites in Iceland could be told apart by country, two hundred in the
  // United Kingdom cannot.
  const place = (from: number, to: number, location: string) => {
    for (let index = from; index < to; index += 1) merge(`leads/good-old-${index}`, { location });
  };
  place(0, 2, "Reykjavik, Iceland");
  place(2, 202, "London, United Kingdom");
  await runBackfeed(live);

  expect(results().map(([, saved]) => Object.keys(saved).sort())).toEqual([["invites", "sends", "workspaceId"], ["invites", "workspaceId"]]);
  const { invites, sends } = resultsOf("good");
  expect([total(invites), total(sends)]).toEqual([588, 60]);
  expect(new Set(invites.flatMap((row) => Object.keys(row)))).toEqual(new Set([
    "period", "sender", "kind", "country", "waitedDays", "accepted", "replied", "negative", "count",
  ]));
  expect(new Set(sends.flatMap((row) => Object.keys(row)))).toEqual(new Set([
    "period", "score", "priorSends", "styles", "window", "localHour", "count",
  ]));
  const countries = new Set(invites.map((row) => (row as { country?: string | null }).country));
  expect(countries).toEqual(new Set([null, "united kingdom"]));
  expect(new Set(invites.map((row) => (row as { sender?: string }).sender))).toEqual(new Set(["acc"]));
  // The nearest thing to a date is the number of its four weeks.
  const now = Math.floor(Date.now() / RESULT_PERIOD_MS);
  for (const { period } of [...invites, ...sends] as { count: number; period?: number }[]) {
    expect(Number.isInteger(period) && period! <= now && period! >= now - 5).toBe(true);
  }
  expect(JSON.stringify(results())).not.toMatch(/Ada|Lovelace|good|linkedin|reykjavik|london|\d{4}-\d\d/i);
  for (const [key] of documents) {
    if (key.startsWith("outreachEvents/")) expect(JSON.stringify(results())).not.toContain(documents.get(key)!.leadKey as string);
  }
});

const savedRow = (daysAgo: number, count: number, extra: Document = {}) => ({
  period: Math.floor((Date.now() - daysAgo * DAY) / RESULT_PERIOD_MS), sender: "acc", kind: "csv", country: null,
  waitedDays: 21, accepted: true, replied: false, negative: false, count, ...extra,
});

test("saved counts age like the invites they stand for, and an empty record is removed", async () => {
  documents.set("backfeedResults/aging", { workspaceId: "ws", invites: [savedRow(200, 40), savedRow(100, 7)] });
  documents.set("backfeedResults/aged", { workspaceId: "ws", invites: [savedRow(200, 40)] });
  documents.set("backfeedResults/other", { workspaceId: "another", invites: [savedRow(200, 40), savedRow(100, 9)] });
  // A preview counts the same and removes nothing.
  const { invites } = await loadResults("ws", Date.now(), true);
  expect([...invites.values()].flat()).toHaveLength(7);
  expect(documents.has("backfeedResults/aged")).toBe(true);
  expect(documents.has("automationLocks/backfeed-reads-ranking")).toBe(false);
  await runBackfeed(live);
  expect(state()!.counted).toBe(1176 + 7);
  expect(["aging", "aged", "other"].filter((id) => documents.has(`backfeedResults/${id}`))).toEqual(["aging", "other"]);
});

test("a deleted agent's account is told apart the way it is for a live one", async () => {
  // "old" is the same person's account from before a reconnect. "gone" has no
  // record left, so it must not count as the account that sends today.
  accounts = [
    { id: "old", accountId: "li-1", status: "disconnected" },
    { id: "acc", accountId: "li-1", status: "connected" },
  ];
  documents.set("backfeedResults/deleted", {
    workspaceId: "ws", invites: ["old", "gone"].map((sender) => savedRow(60, 5, { sender, country: "gb" })),
  });
  const { invites: saved } = await loadResults("ws", Date.now(), true);
  const run = await runBackfeedForWorkspace(workspace, { nowMs: Date.now(), write: false, state: state(), saved });
  expect([...new Set(run.deleted.map(({ path }) => path.join(" ")))]).toEqual(["acc csv gb", "none:gone csv gb"]);
});

test("the comparison of the two sides stays with invites it can still see", async () => {
  // Saved counts do not say which side an invite was on.
  documents.set("backfeedResults/deleted", { workspaceId: "ws", invites: [savedRow(40, 900, { accepted: false })] });
  ranYesterday({ mode: "acting", actingSince: iso(Date.now() - 120 * DAY) });
  await runBackfeed(live);
  const { treated, control } = state()!.arms!;
  expect(treated.invites + control.invites).toBeLessThanOrEqual(1176);
  expect(state()!.mode).toBe("acting");
});

test("counts that cannot be saved cost neither the day nor yesterday's counts", async () => {
  seedAgents();
  const kept = { workspaceId: "ws", invites: [savedRow(60, 3)] };
  documents.set(`backfeedResults/${outreachCampaignKey("ws", "good")}`, kept);
  resultsFail = true;
  expect(await runBackfeed(live)).toBe(6);
  expect(state()).toMatchObject({ mode: "acting", counted: 1176 });
  expect(state()!.lastError).toBeUndefined();
  expect(results()).toEqual([[`backfeedResults/${outreachCampaignKey("ws", "good")}`, kept]]);
});

test("with the switch off nothing is saved, and a preview saves nothing either", async () => {
  await runBackfeedForWorkspace(workspace, { nowMs: Date.now(), write: false, state: state() });
  expect(results()).toEqual([]);
  switchOff();
  await runBackfeed(live);
  expect(results()).toEqual([]);
});

test("deleting the workspace deletes the counts too", async () => {
  seedAgents();
  merge("workspaces/ws", { id: "ws", ownerId: "ws" });
  documents.set("backfeedResults/other", { workspaceId: "another", invites: [savedRow(60, 3)] });
  await runBackfeed(live);
  expect(results().length).toBe(3);
  await data.deleteOwnedWorkspace("ws", "ws");
  expect(results().map(([key]) => key)).toEqual(["backfeedResults/other"]);
});
