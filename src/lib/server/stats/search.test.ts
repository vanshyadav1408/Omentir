import { afterAll, afterEach, beforeAll, expect, mock, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

mock.module("server-only", () => ({}));
const { SEARCH_TABLE_ROWS, loadSearchOverview, loadSearchTables, sumSearchRows } = await import("./search");
const { SEARCH_PAGE_ROWS, searchAnalytics } = await import("./search-console");

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// 11:30 in India on Dec 19, which is still 22:00 on Dec 18 for Google (Pacific time).
const NOW = Date.parse("2026-12-19T06:00:00Z");
const INDIA_TODAY = Date.parse("2026-12-19T00:00:00+05:30");

const originalFetch = globalThis.fetch;
const originalKey = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
beforeAll(() => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  process.env.FIREBASE_SERVICE_ACCOUNT_KEY = JSON.stringify({
    project_id: "test-project",
    client_email: "stats@test-project.iam.gserviceaccount.com",
    private_key: privateKey,
  });
});
afterEach(() => { globalThis.fetch = originalFetch; });
afterAll(() => {
  if (originalKey === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
  else process.env.FIREBASE_SERVICE_ACCOUNT_KEY = originalKey;
});

type Body = { startDate: string; endDate: string; dimensions: string[]; dataState: string; startRow: number };
type Row = { keys: string[]; clicks: number; impressions: number; position: number };

/** Stands in for Google: signs the app in, answers each Search Console call from `answer`, and returns the calls made. */
function google(answer: (body: Body) => { rows?: Row[]; metadata?: Record<string, string> }) {
  const calls: Body[] = [];
  globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes("oauth2.googleapis.com")) return Response.json({ access_token: "token", expires_in: 3600 });
    const body = JSON.parse(String(init?.body)) as Body;
    calls.push(body);
    return Response.json(answer(body));
  }) as unknown as typeof fetch;
  return calls;
}

const row = (keys: string[], clicks: number, impressions = 100, position = 5): Row => ({ keys, clicks, impressions, position });
const hourAt = (ms: number, clicks: number) => row([new Date(ms).toISOString()], clicks);

test("position is averaged by impressions, so one stray result cannot move it", () => {
  const totals = sumSearchRows([row([], 0, 1000, 2), row([], 0, 1, 90)]);
  expect(totals.impressions).toBe(1001);
  // A plain average of the two rows would say 46.
  expect(totals.position).toBeCloseTo(2.09, 2);
});

test("hours Google is still counting stay out of both sides of the change, so a live period does not read as a drop", async () => {
  const from = NOW - DAY;
  const open = Date.parse("2026-12-18T16:00:00-08:00");
  const calls = google(() => ({
    rows: [
      // 10 clicks in every finished hour of the last two days, then one hour Google has only begun.
      ...Array.from({ length: 42 }, (_, i) => hourAt(from - DAY + i * HOUR, 10)),
      hourAt(open, 1),
    ],
    metadata: { firstIncompleteHour: "2026-12-18T16:00:00-08:00" },
  }));

  const data = await loadSearchOverview({ from: new Date(from), to: new Date(NOW) }, "hour", NOW);

  // The number on the page is everything Google has so far.
  expect(data.totals.clicks).toBe(181);
  // 18 finished hours against the same 18 hours a day earlier. The whole previous day would be 240.
  expect(data.compare?.current.clicks).toBe(180);
  expect(data.compare?.previous.clicks).toBe(180);
  expect(data.countingFrom).toBe("2026-12-19 05:30");
  expect(data.days).toBe("india");
  // One call covers both periods, asked for in Google's own (Pacific) dates.
  expect(calls).toEqual([expect.objectContaining({ startDate: "2026-12-16", endDate: "2026-12-18", dimensions: ["hour"], dataState: "hourly_all" })]);
});

test("Today is cut at India midnight, though Google's day began 13 hours later", async () => {
  google(() => ({
    rows: [
      // 23:30 on Dec 18 in India: yesterday.
      row(["2026-12-18T10:00:00-08:00"], 50),
      // 00:30 on Dec 19 in India: today.
      row(["2026-12-18T11:00:00-08:00"], 4),
    ],
  }));

  const data = await loadSearchOverview({ from: new Date(INDIA_TODAY), to: new Date(NOW) }, "hour", NOW);

  expect(data.totals.clicks).toBe(4);
  expect(data.series).toEqual([{ bucket: "2026-12-19 00:00", clicks: 4, impressions: 100, position: 5 }]);
});

test("a week that reaches past the hourly rows compares finished Google days with the same days a week earlier", async () => {
  const from = INDIA_TODAY - 6 * DAY;
  const perDay: Record<string, number> = {
    // The previous week. Dec 11 and 12 pair with days Google has not finished, so they must not count.
    "2026-12-06": 10, "2026-12-07": 10, "2026-12-08": 10, "2026-12-09": 10, "2026-12-10": 10, "2026-12-11": 500, "2026-12-12": 500,
    // This week. Google is still counting Dec 18.
    "2026-12-13": 12, "2026-12-14": 12, "2026-12-15": 12, "2026-12-16": 12, "2026-12-17": 12, "2026-12-18": 3,
  };
  const calls = google((body) =>
    body.dimensions[0] === "date"
      ? { rows: Object.entries(perDay).map(([date, clicks]) => row([date], clicks)), metadata: { firstIncompleteDate: "2026-12-18" } }
      : { rows: [hourAt(from + HOUR, 7)] },
  );

  const data = await loadSearchOverview({ from: new Date(from), to: new Date(NOW) }, "day", NOW);

  expect(data.totals.clicks).toBe(7);
  expect(data.compare?.current.clicks).toBe(60);
  expect(data.compare?.previous.clicks).toBe(50);
  expect(calls.find((call) => call.dimensions[0] === "date")).toEqual(
    expect.objectContaining({ startDate: "2026-12-06", endDate: "2026-12-19", dataState: "all" }),
  );
});

test("a period older than the hourly rows shows Google's own days and says so", async () => {
  const from = INDIA_TODAY - 29 * DAY;
  google(() => ({
    rows: [row(["2026-11-19"], 900), row(["2026-11-20"], 5), row(["2026-12-17"], 8)],
    metadata: { firstIncompleteDate: "2026-12-18" },
  }));

  const data = await loadSearchOverview({ from: new Date(from), to: new Date(NOW) }, "day", NOW);

  expect(data.days).toBe("google");
  // Nov 19 belongs to the previous 30 days.
  expect(data.totals.clicks).toBe(13);
  expect(data.series.map((point) => point.bucket)).toEqual(["2026-11-20", "2026-12-17"]);
  expect(data.countingFrom).toBe("2026-12-18");
});

test("a rolling window older than the hourly rows is refused, not shown as two whole Google days", async () => {
  const calls = google(() => ({ rows: [] }));
  const to = NOW - 12 * DAY;
  const range = { from: new Date(to - DAY), to: new Date(to) };

  await expect(loadSearchOverview(range, "hour", NOW)).rejects.toThrow("Hourly numbers from Google");
  await expect(loadSearchTables(range, NOW)).rejects.toThrow("Hourly numbers from Google");
  expect(calls).toHaveLength(0);
});

test("a table adds up each value across the hours of the period, leaves out hours before it, and keeps rows nobody clicked", async () => {
  const before = "2026-12-18T10:00:00-08:00";
  const first = "2026-12-18T11:00:00-08:00";
  const second = "2026-12-18T12:00:00-08:00";
  const rows: Record<string, Row[]> = {
    query: [
      row([before, "omentir"], 50, 50, 1),
      row([first, "omentir"], 2, 3, 1),
      row([second, "omentir"], 1, 7, 2),
      row([second, "linkedin tool"], 0, 40, 9),
    ],
    page: [row([first, "https://omentir.com/pricing"], 1)],
    country: [row([first, "usa"], 1)],
    device: [row([first, "MOBILE"], 1)],
  };
  google((body) => ({ rows: rows[body.dimensions[1]] }));

  const tables = await loadSearchTables({ from: new Date(INDIA_TODAY), to: new Date(NOW) }, NOW);

  expect(tables.queries.total).toBe(2);
  expect(tables.queries.rows[0]).toEqual({ key: "omentir", label: "omentir", clicks: 3, impressions: 10, position: 1.7 });
  // Most searches get no click. Dropping them is what left the old lists nearly empty.
  expect(tables.queries.rows[1]).toEqual({ key: "linkedin tool", label: "linkedin tool", clicks: 0, impressions: 40, position: 9 });
  expect(tables.pages.rows[0].label).toBe("/pricing");
  expect(tables.countries.rows[0].label).toBe("United States");
  expect(tables.devices.rows[0].label).toBe("Mobile");
});

test("a long table is cut after the rows with the most clicks, then impressions, and still counts every row", async () => {
  const many = Array.from({ length: SEARCH_TABLE_ROWS + 5 }, (_, i) => row([`query ${i}`], 0, i + 1));
  const top = row(["omentir"], 2, 1);
  google((body) => ({ rows: body.dimensions[0] === "query" ? [...many, top] : [] }));
  const from = INDIA_TODAY - 29 * DAY;

  const tables = await loadSearchTables({ from: new Date(from), to: new Date(NOW) }, NOW);

  expect(tables.queries.total).toBe(SEARCH_TABLE_ROWS + 6);
  expect(tables.queries.rows).toHaveLength(SEARCH_TABLE_ROWS);
  // Clicks first, so one click beats any number of impressions.
  expect(tables.queries.rows[0].label).toBe("omentir");
  expect(tables.queries.rows[1].impressions).toBe(SEARCH_TABLE_ROWS + 5);
});

test("an answer longer than one Google page is read to the end, or the totals would come out low", async () => {
  const calls = google((body) => ({
    rows: body.startRow === 0 ? Array.from({ length: SEARCH_PAGE_ROWS }, (_, i) => row([`query ${i}`], 1)) : [row(["last query"], 1)],
  }));

  const answer = await searchAnalytics({ startDate: "2026-12-01", endDate: "2026-12-10", dimensions: ["query"] });

  expect(answer.rows).toHaveLength(SEARCH_PAGE_ROWS + 1);
  expect(calls.map((call) => call.startRow)).toEqual([0, SEARCH_PAGE_ROWS]);
});
