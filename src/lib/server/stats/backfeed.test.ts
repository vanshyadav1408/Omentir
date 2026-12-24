import { afterEach, beforeEach, expect, mock, setSystemTime, test } from "bun:test";

mock.module("server-only", () => ({}));
let events = 0;
let downloaded = 0;
let addedAfterCount = 0;
let states = 0;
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

mock.module("../firebase", () => ({
  getDb: () => ({
    collection: (name: string) => name === "outreachEvents" ? query() : name === "automationLocks" ? gapQuery() : {
      limit() { return this; },
      count: () => ({ get: async () => ({ data: () => ({ count: states }) }) }),
    },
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
