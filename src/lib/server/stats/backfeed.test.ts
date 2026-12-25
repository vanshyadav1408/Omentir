import { afterEach, beforeEach, expect, mock, setSystemTime, test } from "bun:test";

mock.module("server-only", () => ({}));
let events = 0;
let downloaded = 0;
let addedAfterCount = 0;
let states = 0;
let stateDocs: Record<string, object> = {};
let workspaceDocs: Record<string, object> = {};
let gapMonth = "";
let budget: { day: string; used: number } | undefined;
let day = 0;
const range = { from: new Date("2026-10-01"), to: new Date("2026-11-01") };
const event = { at: "2026-10-02T12:00:00.000Z", kind: "follow_up", workspaceId: "ws", leadKey: "lead" };

function query(offset = 0, limit = Infinity) {
  const size = () => Math.min(limit, events - offset);
  return {
    where() { return this; },
    orderBy() { return this; },
    select() { return this; },
    limit: (n: number) => query(offset, n),
    startAfter: (doc: { index: number }) => query(doc.index + 1),
    count: () => ({
      get: async () => {
        const count = size();
        events += addedAfterCount;
        addedAfterCount = 0;
        return { data: () => ({ count }) };
      },
    }),
    get: async () => {
      const docs = Array.from({ length: size() }, (_, i) => ({ index: offset + i, data: () => event }));
      downloaded += docs.length;
      return { docs, size: docs.length };
    },
  };
}

function gapQuery(from = "", until = "") {
  return {
    doc: (id: string) => id,
    where: (field: string, op: string, value: string) => {
      expect(field).toBe("backfeedGapMonth");
      return op === ">=" ? gapQuery(value, until) : gapQuery(from, value);
    },
    limit() { return this; },
    get: async () => ({ empty: !gapMonth || gapMonth < from || gapMonth > until }),
  };
}

const listed = (docs: Record<string, object>, only: (doc: object) => boolean = () => true) => {
  const rows = Object.entries(docs).filter(([, doc]) => only(doc)).map(([id, doc]) => ({ id, data: () => doc }));
  return { size: rows.length, docs: rows };
};
const switchedOn = (doc: object) => (doc as { settings?: { backfeedEnabled?: boolean } }).settings?.backfeedEnabled === true;

mock.module("../firebase", () => ({
  getDb: () => ({
    collection: (name: string) => name === "outreachEvents" ? query() : name === "automationLocks" ? gapQuery() : name === "workspaces" ? {
      doc: (id: string) => id,
      where() { return this; },
      select() { return this; },
      limit() { return this; },
      count: () => ({ get: async () => ({ data: () => ({ count: listed(workspaceDocs, switchedOn).size }) }) }),
      get: async () => listed(workspaceDocs, switchedOn),
    } : {
      limit() { return this; },
      count: () => ({ get: async () => ({ data: () => ({ count: states || listed(stateDocs).size }) }) }),
      get: async () => listed(stateDocs),
    },
    getAll: async (...ids: unknown[]) => ids.filter((id) => typeof id === "string").map((id) => ({
      id, data: () => workspaceDocs[id as string],
    })),
    runTransaction: async (fn: (transaction: unknown) => Promise<boolean>) => fn({
      get: async (id: string) => {
        expect(id).toBe("backfeed-reads-report");
        return { data: () => budget };
      },
      set: (_id: string, patch: typeof budget) => { budget = patch; },
    }),
  }),
}));
const { loadBackfeedData, BackfeedReportLimit } = await import("./backfeed");

beforeEach(() => {
  setSystemTime(new Date(Date.UTC(2026, 11, ++day)));
  budget = undefined;
  gapMonth = "";
  events = downloaded = addedAfterCount = states = 0;
  stateDocs = {};
  workspaceDocs = {};
});
afterEach(() => setSystemTime());

test("a large period costs only an index count, and a shorter period can still load", async () => {
  events = 50_001;
  await expect(loadBackfeedData(range)).rejects.toThrow(BackfeedReportLimit);
  expect(downloaded).toBe(0);
  events = 1_001;
  expect((await loadBackfeedData(range)).activity.manualFollowUps).toBe(1_001);
  expect(downloaded).toBe(1_001);
});

test("new events during pagination cannot turn an oversized cohort into a partial report", async () => {
  events = 50_000;
  addedAfterCount = 1;
  await expect(loadBackfeedData(range)).rejects.toThrow(BackfeedReportLimit);
  expect(downloaded).toBe(50_000);
});

test("all ranges share the daily read limit, including refreshes and incomplete scans", async () => {
  events = 50_000;
  addedAfterCount = 1;
  await expect(loadBackfeedData(range)).rejects.toThrow(BackfeedReportLimit);
  events = 50_000;
  for (let i = 0; i < 3; i++) {
    expect((await loadBackfeedData(range)).activity.manualFollowUps).toBe(50_000);
  }
  await expect(loadBackfeedData({ ...range, to: new Date("2026-10-03") })).rejects.toThrow(/midnight UTC/);
  expect(downloaded).toBe(200_000);
  events = 1;
  expect((await loadBackfeedData(range)).activity.manualFollowUps).toBe(1);
  setSystemTime(new Date(Date.UTC(2026, 11, ++day)));
  events = 50_000;
  expect((await loadBackfeedData(range)).activity.manualFollowUps).toBe(50_000);
});

test("concurrent periods cannot multiply the server memory needed for a report", async () => {
  events = 20;
  const first = loadBackfeedData(range);
  await expect(loadBackfeedData({ ...range, to: new Date("2026-10-03") })).rejects.toThrow(/loading/);
  expect((await first).activity.manualFollowUps).toBe(20);
  expect(downloaded).toBe(20);
});

test("another server's reservation counts against this process, even after a restart", async () => {
  budget = { day: new Date().toISOString().slice(0, 10), used: 249_988 };
  events = 2;
  await expect(loadBackfeedData(range)).rejects.toThrow(/midnight UTC/);
  expect(downloaded).toBe(0);
  events = 1;
  expect((await loadBackfeedData(range)).activity.manualFollowUps).toBe(1);
  expect(budget.used).toBe(250_000);
});

test("an empty range cannot bypass the read limit on learner and workspace documents", async () => {
  budget = { day: new Date().toISOString().slice(0, 10), used: 249_900 };
  states = 60;
  await expect(loadBackfeedData(range)).rejects.toThrow(/midnight UTC/);
  expect(downloaded).toBe(0);
});

test("the report warns about gaps in the outcome window even when the selected month had no events", async () => {
  gapMonth = "2026-11";
  expect((await loadBackfeedData(range)).collectionLimited).toBe(true);
  gapMonth = "2026-12";
  expect((await loadBackfeedData(range)).collectionLimited).toBeUndefined();
});

test("the page can tell a busy report, which it asks for again, from a limit that will not pass", async () => {
  events = 20;
  const first = loadBackfeedData(range);
  const busy = await loadBackfeedData(range).catch((error) => error);
  expect(busy).toMatchObject({ busy: true });
  await first;
  events = 50_001;
  expect(await loadBackfeedData(range).catch((error) => error)).toMatchObject({ busy: false });
});

test("a workspace where Backfeed is on but skipped says why, instead of showing what it did before", async () => {
  const active = { status: "active" };
  const on = { backfeedEnabled: true };
  const state = { mode: "acting", reason: "proven", lastRunAt: "2026-11-01T00:00:00Z" };
  workspaceDocs = {
    running: { name: "Running", settings: on, billing: active },
    ended: { name: "Ended plan", settings: on, billing: { status: "canceled" } },
    paused: { name: "Paused", settings: { ...on, outreachPaused: true }, billing: active },
    fresh: { name: "Fresh", settings: on, billing: active },
    // Never paid and never ran: nothing to report.
    visitor: { name: "Visitor", settings: on },
    off: { name: "Off", settings: { backfeedEnabled: false }, billing: active },
  };
  stateDocs = { running: state, ended: state, paused: state, off: { mode: "off" } };
  const rows = (await loadBackfeedData(range)).learner!;
  expect(Object.fromEntries(rows.map((row) => [row.workspace, row.idle ?? row.mode]))).toEqual({
    Running: "acting", "Ended plan": "no_plan", Paused: "outreach_paused", Fresh: "first_run", Off: "off",
  });
});

test("the report adds up the message trials of every workspace", async () => {
  const trial = (sent: number) => ({
    message: 1, style: "short", chance: 0.6, gain: 0.02, spread: 0.08,
    usual: { sent, answered: 2, refused: 1 }, changed: { sent, answered: 3, refused: 0 },
  });
  workspaceDocs = { a: {}, b: {} };
  stateDocs = { a: { messageTrials: [trial(30)] }, b: { messageTrials: [trial(50)] } };
  expect((await loadBackfeedData(range)).messageTrials).toMatchObject([
    { message: 1, style: "short", workspaces: 2, usual: { sent: 80, answered: 4, refused: 2 }, changed: { sent: 80 } },
  ]);
});
