import { describe, expect, test } from "bun:test";
import { billedLinkedInAccountLimit, commercialPlanLimits, limitFeatureLines } from "./plan-limits";

describe("commercialPlanLimits", () => {
  test("every self-serve plan stops at 50 agents and 50 campaigns per workspace, because leads are capped per agent and an open agent count would leave that cap with no ceiling", () => {
    // "lifetime" is what an AppSumo license holds; undefined is the fail-closed default.
    for (const plan of ["solo", "startup", "lifetime", undefined] as const) {
      expect(commercialPlanLimits(plan).agents).toBe(50);
      expect(commercialPlanLimits(plan).campaigns).toBe(50);
    }
  });

  test("enterprise stays uncapped, as the sales-assisted plan is sold", () => {
    expect(commercialPlanLimits("enterprise").agents).toBe(Number.POSITIVE_INFINITY);
    expect(commercialPlanLimits("enterprise").campaigns).toBe(Number.POSITIVE_INFINITY);
  });

  test("the Pro pricing rows state the caps that are enforced, so the page cannot promise unlimited agents while creation stops at 50", () => {
    const lines = limitFeatureLines("solo");
    expect(lines).toContain("50 AI agents");
    expect(lines).toContain("50 campaigns");
    expect(lines.join(" ")).not.toMatch(/Unlimited (AI agents|campaigns)/);
  });
});

describe("billedLinkedInAccountLimit", () => {
  test("adds paid extra seats on top of the included LinkedIn account so a 10-seat add-on can connect 11 accounts", () => {
    expect(billedLinkedInAccountLimit("solo", 0)).toBe(1);
    expect(billedLinkedInAccountLimit("solo", 10)).toBe(11);
  });

  test("leaves enterprise uncapped so extra-seat checkout is not required there", () => {
    expect(billedLinkedInAccountLimit("enterprise", 3)).toBe(Number.POSITIVE_INFINITY);
  });
});
