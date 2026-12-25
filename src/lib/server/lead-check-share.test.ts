import { describe, expect, test } from "bun:test";
import { checksWanted, shareLeadChecks, type AgentToCome, type LeadCheckUse } from "./lead-check-share";

const now = Date.parse("2026-12-28T10:00:00.000Z");
const HALF_AN_HOUR = 30 * 60_000;
const other = (change: Partial<AgentToCome> = {}): AgentToCome => ({ used: 0, wants: Infinity, ...change });
const share = (others: AgentToCome[], own: LeadCheckUse = {}, usedByDone = 0, limit = 300) =>
  shareLeadChecks({
    limit, own, others, now,
    total: usedByDone + (own.used || 0) + others.reduce((sum, { used }) => sum + used, 0),
  });

describe("how many lead checks an agent may use", () => {
  test("all of them when it is the only one", () => {
    expect(share([])).toMatchObject({ part: 300, maySearch: true });
  });

  test("an equal part while nobody knows what the others need", () => {
    expect(share([other(), other()]).part).toBe(100);
    expect(share(Array.from({ length: 29 }, () => other())).part).toBe(10);
  });

  test("more than that when the others need little", () => {
    // Split evenly, one agent of 33 got 9 checks while two thirds went unused.
    expect(share(Array.from({ length: 32 }, () => other({ wants: 5 }))).part).toBe(140);
    expect(share([other({ wants: 20 }), other()]).part).toBe(140);
  });

  test("what the others used is gone, also when they are done for today", () => {
    expect(share([], {}, 250).part).toBe(50);
    expect(share([other({ used: 100, wants: 100 })]).part).toBe(200);
    expect(share([], {}, 300)).toMatchObject({ part: 0, maySearch: false, lookAgainAt: null });
  });

  test("an agent that already had more than the rest does not make the others' part smaller", () => {
    expect(share([other({ used: 200 })]).part).toBe(100);
  });
});

test("whatever the order and the need, nobody who comes later finds less than an equal part", () => {
  let seed = 1;
  const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
  for (let round = 0; round < 500; round += 1) {
    const needs = Array.from({ length: 1 + random(50) }, () => (random(3) ? random(30) : random(400)));
    const used: number[] = [];
    needs.forEach((need, index) => {
      const { part } = share(needs.slice(index + 1).map(() => other()), {}, used.reduce((sum, n) => sum + n, 0));
      expect(part).toBeGreaterThanOrEqual(Math.floor(300 / needs.length));
      used.push(Math.min(need, part));
    });
    expect(used.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(300);
  }
});

describe("an agent that ran out of its part", () => {
  const own = { used: 100, short: true };

  test("waits until the others had their first search of the day", () => {
    const at = now + 3 * 60 * 60_000;
    expect(share([other({ firstSearchAt: at, wants: 10 })], own)).toMatchObject({ maySearch: false, lookAgainAt: at + HALF_AN_HOUR });
    // One that is due already is searching, or about to.
    expect(share([other({ firstSearchAt: now - 1, wants: 10 })], own).lookAgainAt).toBe(now + HALF_AN_HOUR);
  });

  test("comes back for what they left over", () => {
    expect(share([], own, 120)).toMatchObject({ part: 180, maySearch: true, lookAgainAt: now + HALF_AN_HOUR });
  });

  test("goes before one that got enough, which only takes what is still left then", () => {
    const { lookAgainAt, searchMoreAt } = share([], own, 120);
    expect(searchMoreAt).toBeGreaterThan(lookAgainAt!);
  });

  test("does not search LinkedIn again for a handful of checks", () => {
    expect(share([], own, 197)).toMatchObject({ maySearch: false, lookAgainAt: null });
  });

  test("is done for today when the rest belongs to others as short as it is", () => {
    expect(share([other({ used: 100 }), other({ used: 97 })], own)).toMatchObject({ maySearch: false, lookAgainAt: null });
  });
});

test("what is kept for an agent is what it needed the day before, or an equal part when that is not known", () => {
  expect(checksWanted({ used: 12 })).toBe(17);
  expect(checksWanted({})).toBe(5);
  // New, or stopped by its part: nobody knows how many it needs.
  expect(checksWanted(undefined)).toBe(Infinity);
  expect(checksWanted({ used: 100, short: true })).toBe(Infinity);
});
