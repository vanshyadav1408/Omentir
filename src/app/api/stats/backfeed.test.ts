import { afterEach, expect, mock, setSystemTime, test } from "bun:test";
import type { NextRequest } from "next/server";
import type { StatsAccess } from "@/lib/server/stats/access";

mock.module("server-only", () => ({}));
let access: StatsAccess = "signed-out";
const read = mock(async () => ({ activity: { replies: 42 } }));
mock.module("@/lib/server/stats/access", () => ({ statsAccess: async () => access }));
const backfeed = await import("@/lib/server/stats/backfeed");
mock.module("@/lib/server/stats/backfeed", () => ({ ...backfeed, loadBackfeedData: read }));
const posthog = await import("@/lib/server/stats/posthog-query");
mock.module("@/lib/server/stats/posthog-query", () => ({ ...posthog, statsBackendConfigured: () => false }));
const { GET } = await import("./route");

afterEach(() => {
  setSystemTime();
  read.mockClear();
  access = "signed-out";
});

test("only the Stats owner can load Backfeed Data, including cached results, without a PostHog key", async () => {
  const request = { nextUrl: new URL("https://stats.omentir.com/api/stats?section=backfeed") } as NextRequest;
  expect((await GET(request)).status).toBe(401);
  access = "denied";
  expect((await GET(request)).status).toBe(404);
  expect(read).not.toHaveBeenCalled();
  access = "allowed";
  const report = await GET(request);
  expect(report.status).toBe(200);
  expect((await report.json()).data.activity.replies).toBe(42);
  expect(read).toHaveBeenCalledTimes(1);
  access = "denied";
  expect((await GET(request)).status).toBe(404);
  expect(read).toHaveBeenCalledTimes(1);
});

test("chart intervals share one report and a failed refresh cannot trigger repeated stale polls", async () => {
  access = "allowed";
  setSystemTime(new Date("2026-12-01T00:00Z"));
  const request = (interval: string) => ({
    nextUrl: new URL(`https://stats.omentir.com/api/stats?section=backfeed&period=7d&interval=${interval}`),
  }) as NextRequest;
  const responses = await Promise.all([GET(request("hour")), GET(request("day"))]);
  expect(responses.map((r) => r.status)).toEqual([200, 200]);
  expect((await GET(request("day"))).status).toBe(200);
  expect(read).toHaveBeenCalledTimes(1);
  setSystemTime(new Date("2026-12-01T00:06Z"));
  read.mockRejectedValueOnce(new backfeed.BackfeedReportLimit("Choose a shorter period."));
  const limited = await GET(request("hour"));
  expect(limited.status).toBe(429);
  expect(await limited.json()).toEqual({ error: "Choose a shorter period." });
  expect(read).toHaveBeenCalledTimes(2);
});
