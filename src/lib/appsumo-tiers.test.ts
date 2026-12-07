import { describe, expect, test } from "bun:test";
import { appSumoTierLimits, appSumoTierOf, normalizeAppSumoTier } from "./appsumo-tiers";
import { billedLinkedInAccountLimit } from "./plan-limits";

describe("AppSumo tiers", () => {
  test("each tier grants what the listing sells: 1 and 3 LinkedIn accounts", () => {
    expect(appSumoTierLimits(1).linkedInAccounts).toBe(1);
    expect(appSumoTierLimits(2).linkedInAccounts).toBe(3);
  });

  test("workspaces are capped at one per included account, because each one runs its own daily lead discovery on a price paid once", () => {
    expect(appSumoTierLimits(1).workspaces).toBe(1);
    expect(appSumoTierLimits(2).workspaces).toBe(3);
  });

  test("a tier this code does not know gets tier 1, never more than was provably bought", () => {
    expect(normalizeAppSumoTier(4)).toBe(1);
    expect(normalizeAppSumoTier(0)).toBe(1);
    expect(normalizeAppSumoTier(undefined)).toBe(1);
    expect(normalizeAppSumoTier("2")).toBe(2);
  });

  test("the listing sells two tiers, so a tier 3 nobody could buy unlocks no more than tier 1", () => {
    expect(normalizeAppSumoTier(3)).toBe(1);
    expect(appSumoTierLimits(3)).toEqual({ linkedInAccounts: 1, workspaces: 1 });
  });
});

describe("appSumoTierOf", () => {
  test("reads the tier from an AppSumo license", () => {
    expect(appSumoTierOf({ provider: "appsumo", plan: "lifetime", appsumoTier: 2 })).toBe(2);
  });

  test("ignores tier fields left on billing by an earlier license, so a later Whop plan does not inherit three accounts", () => {
    expect(appSumoTierOf({ provider: "whop", plan: "solo", appsumoTier: 2 })).toBeUndefined();
    expect(appSumoTierOf({ provider: "whop", plan: "lifetime", appsumoTier: 2 })).toBeUndefined();
    expect(appSumoTierOf(undefined)).toBeUndefined();
  });
});

describe("billedLinkedInAccountLimit with an AppSumo tier", () => {
  test("the tier's accounts replace the plan's single included account", () => {
    expect(billedLinkedInAccountLimit("lifetime", 0, 1)).toBe(1);
    expect(billedLinkedInAccountLimit("lifetime", 0, 2)).toBe(3);
  });

  test("paid extra seats still stack on top, so a license holder can buy more accounts monthly", () => {
    expect(billedLinkedInAccountLimit("lifetime", 2, 2)).toBe(5);
  });

  test("the retired Whop lifetime plan keeps its one account", () => {
    expect(billedLinkedInAccountLimit("lifetime", 0)).toBe(1);
  });
});
