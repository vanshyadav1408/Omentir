import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import type { WorkspaceBilling } from "./types";

// What a workspace may create, by what its owner bought. The AppSumo numbers
// are the ones the listing promises a buyer, so a change here has to be
// matched there.

mock.module("server-only", () => ({}));

const { entitlementsFor } = await import("./entitlements");

// Local mode lifts every limit, which would hide what is tested here.
const savedRunLocally = process.env.RUN_LOCALLY;
beforeAll(() => {
  delete process.env.RUN_LOCALLY;
});
afterAll(() => {
  if (savedRunLocally === undefined) delete process.env.RUN_LOCALLY;
  else process.env.RUN_LOCALLY = savedRunLocally;
});

function billing(patch: Partial<WorkspaceBilling>): WorkspaceBilling {
  return { provider: "appsumo", plan: "lifetime", status: "active", updatedAt: "now", ...patch };
}

describe("entitlementsFor an AppSumo license", () => {
  test("each tier gets the agents per workspace the listing sells: 50, 100 and 200", () => {
    expect(entitlementsFor({ billing: billing({ appsumoTier: 1 }) }).limits.agents).toBe(50);
    expect(entitlementsFor({ billing: billing({ appsumoTier: 2 }) }).limits.agents).toBe(100);
    expect(entitlementsFor({ billing: billing({ appsumoTier: 3 }) }).limits.agents).toBe(200);
  });

  test("campaigns rise with agents, because an agent that does outreach needs a campaign of its own", () => {
    for (const appsumoTier of [1, 2, 3]) {
      const { limits } = entitlementsFor({ billing: billing({ appsumoTier }) });
      expect(limits.campaigns).toBe(limits.agents);
    }
  });

  test("a monthly plan keeps 50, even with a tier left on its billing by an earlier license", () => {
    const limits = entitlementsFor({
      billing: billing({ provider: "whop", plan: "solo", appsumoTier: 3 }),
    }).limits;
    expect(limits.agents).toBe(50);
    expect(limits.campaigns).toBe(50);
  });
});
