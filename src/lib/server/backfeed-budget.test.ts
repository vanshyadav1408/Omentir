import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";

mock.module("server-only", () => ({}));
type RecordData = { used?: number; backfeedGapMonth?: string };
const records = new Map<string, RecordData>();
let calls = 0;
let month = 0;
let current: string;
mock.module("./firebase", () => ({
  getDb: () => ({
    collection: () => ({ doc: (id: string) => id }),
    runTransaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      calls++;
      return fn({
        get: async (id: string) => {
          const value = records.get(id);
          return { data: () => value };
        },
        set: (id: string, patch: RecordData) => records.set(id, { ...records.get(id), ...patch }),
      });
    },
  }),
}));

const {
  DAILY_READS, MONTHLY_EVENTS, MONTHLY_BACKFILL_UNITS, reserveBackfillUnits, reserveOutreachEvents,
} = await import("./backfeed-budget");

beforeEach(() => {
  setSystemTime(new Date(Date.UTC(2028, month++, 1)));
  current = new Date().toISOString().slice(0, 7);
  calls = 0;
  records.clear();
});
afterEach(() => setSystemTime());

test("a 31-day month leaves at least $4 for unmetered costs at Iowa Standard rates", () => {
  // One write and at most one manual-send lead lookup per live event.
  const reads = 31 * (DAILY_READS.report + DAILY_READS.ranking) + MONTHLY_EVENTS + MONTHLY_BACKFILL_UNITS;
  const dollars = (reads * 0.03 + MONTHLY_EVENTS * 0.09) / 100_000;
  expect(dollars).toBeLessThanOrEqual(6);
});

test("simultaneous sends cannot reuse the last reserved event or keep hitting Firestore after exhaustion", async () => {
  const key = `backfeed-events-${current}`;
  records.set(key, { used: MONTHLY_EVENTS - 130 });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const allowed = await Promise.all(Array.from({ length: 150 }, () => reserveOutreachEvents(1)));
    expect(allowed.filter(Boolean)).toHaveLength(130);
    expect(records.get(key)).toEqual({ used: MONTHLY_EVENTS, backfeedGapMonth: current });
    expect(calls).toBe(3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(await reserveOutreachEvents(1)).toBe(false);
    expect(calls).toBe(3);
  } finally {
    warn.mockRestore();
  }
});

test("a batch spanning two blocks spends its existing credits once, and none carry into next month", async () => {
  expect(await reserveOutreachEvents(25)).toBe(true);
  expect(await reserveOutreachEvents(150)).toBe(true);
  expect(await reserveOutreachEvents(81)).toBe(true);
  expect(records.get(`backfeed-events-${current}`)?.used).toBe(256);
  expect(await reserveOutreachEvents(1)).toBe(true);
  expect(calls).toBe(3);
  setSystemTime(new Date(Date.UTC(2028, month++, 1)));
  expect(await reserveOutreachEvents(1)).toBe(true);
  expect(calls).toBe(4);
});

test("insufficient funds reject the entire batch and preserve a warning for later reports", async () => {
  const key = `backfeed-events-${current}`;
  records.set(key, { used: MONTHLY_EVENTS - 3 });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(await reserveOutreachEvents(4)).toBe(false);
    expect(records.get(key)).toEqual({ used: MONTHLY_EVENTS - 3, backfeedGapMonth: current });
  } finally {
    warn.mockRestore();
  }
});

test("history imports cannot consume the live allowance or overspend across restarts", async () => {
  const key = `backfeed-history-${current}`;
  records.set(key, { used: MONTHLY_BACKFILL_UNITS - 50 });
  await reserveBackfillUnits(50);
  await expect(reserveBackfillUnits(1)).rejects.toThrow(/monthly limit/);
  expect(records.get(key)?.used).toBe(MONTHLY_BACKFILL_UNITS);
  expect(await reserveOutreachEvents(1)).toBe(true);
});
