import { afterAll, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import type { Agent } from "./types";

mock.module("server-only", () => ({}));
mock.module("resend", () => ({ Resend: class {} }));
const firebase = await import("./firebase");
// The rest of a tick waits for ever: these tests are about its lead searches.
const never = () => new Promise(() => {});
mock.module("./firebase", () => ({
  ...firebase,
  getDb: () => ({ collection: () => ({ doc: () => ({ get: never, set: never }) }), runTransaction: never }),
}));

let agent: Agent;
let attempts: number;
let counted = 0;
let result: { leadsAdded: number; signalsObserved?: number; finished?: boolean; filterCapReached?: boolean; searchPausedUntil?: number; searchProblem?: string; deadLinks?: string[] };
let ended: (run: { ok: boolean; nextRunAt?: string }) => void;
const data = await import("./data");
mock.module("./data", () => ({
  ...data,
  acquireTickLock: async () => "token",
  claimSystemTask: async () => false,
  listOutreachPausedWorkspaceIds: never,
  getDueAgents: async () => [agent],
  getAgent: async () => agent,
  getWorkspace: async () => ({ id: "ws", billing: { status: "active", plan: "growth" }, settings: {} }),
  getProductProfile: async () => ({}),
  getLinkedInAccountForWorkspace: async () => ({ id: "account" }),
  getLeadCheckShare: async () => ({ part: 300, day: "2026-12-24", maySearch: true, lookAgainAt: null, othersAreShort: false }),
  markAgentStarted: async () => agent,
  getDailyLeadDiscoveryUsage: async () => ({ day: "2026-12-24", discoveredLeads: 0, attempts }),
  recordDailyLeadDiscoveryRun: async () => {
    counted += 1;
    return { discoveredLeads: result.leadsAdded, attempts: attempts + 1 };
  },
  nextDayAgentSlot: async () => "tomorrow",
  markAgentRun: async (_agent: Agent, ok: boolean, options?: { nextRunAt?: string }) => ended({ ok, ...options }),
  logAutomationRun: async () => {},
}));
mock.module("./subscription", () => ({ hasActiveSubscription: () => true }));
const engine = await import("./people-engine");
mock.module("./people-engine", () => ({
  ...engine,
  runPeopleEngineForAgent: async () => ({ signalsObserved: 0, ...result }),
}));
const { runAutomationTick } = await import("./automation");

const SWITCHES = ["AUTOMATION_DISABLED", "AUTOMATION_PAUSED", "AUTOMATION_DRY_RUN", "RUN_LOCALLY"];
const saved = SWITCHES.map((name) => process.env[name]);
for (const name of SWITCHES) delete process.env[name];
afterAll(() => {
  setSystemTime();
  SWITCHES.forEach((name, index) => {
    if (saved[index] !== undefined) process.env[name] = saved[index];
  });
});

const now = Date.parse("2026-12-24T09:00:00.000Z");
const HALF_AN_HOUR = "2026-12-24T09:30:00.000Z";
const search = () =>
  new Promise<{ ok: boolean; nextRunAt?: string; searchProblem?: string; deadLinks?: string[] }>((resolve) => {
    ended = resolve;
    void runAutomationTick({ scheduled: true, dryRun: false });
  });

beforeEach(() => {
  setSystemTime(new Date(now));
  agent = { id: "agent", workspaceId: "ws", status: "active", nextRunAt: "2026-12-24T08:00:00.000Z", mode: "signals", filters: {}, signalSources: {} } as Agent;
  attempts = 0;
  result = { leadsAdded: 0 };
});

test("a paused LinkedIn search does not use up the agent's day", async () => {
  // Four tries half an hour apart all met the same pause, and then the agent
  // slept until tomorrow although the pause ended that afternoon.
  const searchPausedUntil = now + 60 * 60 * 1000;
  counted = 0;
  for (attempts of [0, 3, 9]) {
    result = { leadsAdded: 0, searchPausedUntil };
    expect(await search()).toEqual({ ok: true, nextRunAt: new Date(searchPausedUntil).toISOString() });
  }
  // Nor does it cost a try that is needed once the pause is over.
  expect(counted).toBe(0);
  result = { leadsAdded: 0, signalsObserved: 5, searchPausedUntil };
  await search();
  expect(counted).toBe(1);
  // One account is paused, another one found people: carry on as usual.
  attempts = 0;
  result = { leadsAdded: 4, searchPausedUntil };
  expect(await search()).toEqual({ ok: true, nextRunAt: HALF_AN_HOUR });
  // Today's lead checks are used up, so an hour from now is no use.
  result = { leadsAdded: 0, searchPausedUntil, filterCapReached: true };
  expect(await search()).toEqual({ ok: true, nextRunAt: "tomorrow" });
});

test("LinkedIn's monthly search limit is kept on the agent, so its card can say why few leads arrive", async () => {
  result = { leadsAdded: 1, searchProblem: "limited" };
  expect(await search()).toEqual({ ok: true, searchProblem: "limited", nextRunAt: HALF_AN_HOUR });
});

test("a Steal or Intent Signals agent that found nobody new does not read the same posts again today", async () => {
  const signalSources = { competitorUrls: ["https://www.linkedin.com/company/rival"], founderUrls: [], keywords: [] };
  for (const change of [
    { mode: "steal_customers" as const, signalSources },
    // Read the same 135 people five times in one night on 2026-12-26.
    { mode: "signals" as const, signalSources: { ...signalSources, triggers: ["competitor_engagement" as const] } },
  ]) {
    agent = { ...agent, ...change };
    result = { leadsAdded: 0, finished: true };
    expect(await search()).toEqual({ ok: true });
    // It found people, or could not finish (no time, LinkedIn refused, scoring
    // was down): there may be more.
    result = { leadsAdded: 2, finished: true };
    expect(await search()).toEqual({ ok: true, nextRunAt: HALF_AN_HOUR });
    result = { leadsAdded: 0, finished: false };
    expect(await search()).toEqual({ ok: true, nextRunAt: HALF_AN_HOUR });
  }
});

test("competitor links LinkedIn has no page for are kept on the agent, so its card can name them", async () => {
  const deadLinks = ["https://www.linkedin.com/company/gone"];
  result = { leadsAdded: 1, deadLinks };
  expect(await search()).toEqual({ ok: true, deadLinks, nextRunAt: HALF_AN_HOUR });
});

test("a regular agent short of its target still gets four searches a day", async () => {
  attempts = 2;
  expect(await search()).toEqual({ ok: true, nextRunAt: HALF_AN_HOUR });
  attempts = 3;
  expect(await search()).toEqual({ ok: true });
});
