import { afterAll, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import { firestore, hooks, resetFirestore } from "./test-firestore";

mock.module("server-only", () => ({}));
delete process.env.RUN_LOCALLY;
delete process.env.WHOP_API_KEY;
const firebase = await import("./firebase");
mock.module("./firebase", () => ({
  ...firebase,
  getDb: () => ({
    ...firestore,
    // The test database cannot add up a field. The all-time totals are not what is tested here.
    collection: (name: string) => ({
      ...firestore.collection(name),
      aggregate: () => ({ get: async () => ({ data: () => ({ total: 0 }) }) }),
    }),
  }),
}));
const captured: { event: string; insertId?: string }[] = [];
const posthog = await import("@/lib/posthog-server");
mock.module("@/lib/posthog-server", () => ({
  ...posthog,
  capturePostHogEvent: async (input: { event: string; insertId?: string }) => {
    captured.push(input);
  },
}));
const { PLATFORM_DAILY_EVENT, sendPlatformStatsSnapshot } = await import("./platform-stats");

const days = () => captured.filter(({ event }) => event === PLATFORM_DAILY_EVENT).map(({ insertId }) => insertId);

beforeEach(() => {
  resetFirestore();
  captured.length = 0;
  setSystemTime(new Date("2026-12-28T01:00:00.000Z"));
});
afterAll(() => setSystemTime());

test("yesterday's numbers are sent at the next report when collecting them failed the first time", async () => {
  hooks.afterQuery = (collection) => {
    if (collection === "activityDays") throw new Error("The database is busy.");
  };
  await expect(sendPlatformStatsSnapshot({ dryRun: false })).rejects.toThrow("The database is busy.");
  hooks.afterQuery = undefined;

  setSystemTime(new Date("2026-12-28T07:01:00.000Z"));
  await sendPlatformStatsSnapshot({ dryRun: false });

  expect(days()).toEqual(["platform-daily:2026-12-27"]);
});

test("yesterday's numbers are still sent only once", async () => {
  await sendPlatformStatsSnapshot({ dryRun: false });
  setSystemTime(new Date("2026-12-28T07:01:00.000Z"));
  await sendPlatformStatsSnapshot({ dryRun: false });

  expect(days()).toEqual(["platform-daily:2026-12-27"]);
});
