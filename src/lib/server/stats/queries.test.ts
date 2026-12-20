import { expect, mock, test } from "bun:test";

mock.module("server-only", () => ({}));
const {
  aiQuery,
  allBreakdownsQuery,
  exitLinksQuery,
  goalTotalsQuery,
  overviewQuery,
  payerFirstTouchQuery,
  payersMatchingFiltersQuery,
} = await import("./queries");

const count = (sql: string, part: string) => sql.split(part).length - 1;
// One mark per rule that keeps non-visitors out of the numbers.
const FLEET_RULE = "HAVING count() >= 10 AND countIf(events > 1) * 20 <= count()";
const FULL_SCREEN_RULE = "toFloat(properties.$viewport_height) = toFloat(properties.$screen_height)";
const CHECK_PAGE_RULE = "!= '/human-check'";

test("every visitor number leaves out automated browsers and the human check page", () => {
  // Bots outnumbered people on spike days and the check page topped the page
  // list, so a card that skips the rules shows numbers the others contradict.
  const visitorScans: [name: string, sql: string, scans: number][] = [
    ["overview: KPIs, chart, online now", overviewQuery("day"), 3],
    ["breakdowns", allBreakdownsQuery(), 1],
    ["exit links", exitLinksQuery(), 1],
    ["goals with a filter", goalTotalsQuery(true), 1],
    ["payers matching a filter", payersMatchingFiltersQuery(["p"]), 1],
    ["payer first touch", payerFirstTouchQuery("pages", ["p"]), 1],
  ];
  for (const [name, sql, scans] of visitorScans) {
    expect([name, count(sql, FLEET_RULE)]).toEqual([name, scans]);
    expect([name, count(sql, FULL_SCREEN_RULE)]).toEqual([name, scans]);
    // Once for the visits, once so check-page views never count as activity in a fleet.
    expect([name, count(sql, CHECK_PAGE_RULE)]).toEqual([name, scans * 2]);
  }
});

test("AI crawler activity stays, because crawlers are what that card counts", () => {
  const sql = aiQuery("day");
  expect(sql).toContain("event = '$http_log'");
  expect(sql).not.toContain(FLEET_RULE);
  expect(sql).not.toContain(FULL_SCREEN_RULE);
});

test("a session that began on the human check is listed and filtered under the page the visitor asked for", () => {
  const asked = "extractURLParameter(toString(session.$entry_current_url), 'next')";
  const listed = allBreakdownsQuery();
  const filtered = allBreakdownsQuery([{ key: "$entry_pathname", value: "/pricing" }]);
  expect(listed).toContain(asked);
  // Clicking an entry page row must filter on the same value the row shows.
  expect(count(filtered, asked)).toBe(count(listed, asked) + 1);
  expect(filtered).toMatch(/toString\(session\.\$entry_pathname\)\s*\) = '\/pricing'/);
});
