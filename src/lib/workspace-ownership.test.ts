import type { Workspace } from "./server/types";
import { describe, expect, test } from "bun:test";
import {
  isOriginalWorkspace,
  ownerBillingWorkspaceIds,
  workspaceBelongsToOwner,
  workspaceDisplayName,
  workspaceForTeammate,
  workspaceIsRemovedOnDelete,
} from "./workspace-ownership";

describe("workspaceBelongsToOwner", () => {
  test("treats the original user-id workspace as owned even if ownerId is missing from a caller", () => {
    expect(
      workspaceBelongsToOwner({ id: "user_1", ownerId: "user_1" }, "user_1"),
    ).toBe(true);
    expect(
      workspaceBelongsToOwner({ id: "ws_2", ownerId: "user_1" }, "user_1"),
    ).toBe(true);
    expect(
      workspaceBelongsToOwner({ id: "ws_2", ownerId: "user_1" }, "user_other"),
    ).toBe(false);
  });
});

describe("workspaceIsRemovedOnDelete", () => {
  test("lets an extra workspace leave the switcher so a leftover test company can be removed", () => {
    expect(workspaceIsRemovedOnDelete({ id: "ws_extra", ownerId: "user_1" })).toBe(true);
  });

  test("empties the original user-id workspace instead of removing it because the next page load would recreate it blank and drop billing", () => {
    expect(isOriginalWorkspace({ id: "user_1", ownerId: "user_1" })).toBe(true);
    expect(workspaceIsRemovedOnDelete({ id: "user_1", ownerId: "user_1" })).toBe(false);
  });

  test("treats a workspace whose id is the owner as original even when ownerId was never stored", () => {
    expect(isOriginalWorkspace({ id: "user_1" }, "user_1")).toBe(true);
    expect(workspaceIsRemovedOnDelete({ id: "user_1" }, "user_1")).toBe(false);
  });
});

describe("workspaceDisplayName", () => {
  test("falls back to Workspace when the stored name is blank", () => {
    expect(workspaceDisplayName({ id: "ws", name: "Harborline" })).toBe("Harborline");
    expect(workspaceDisplayName({ id: "ws", name: "  " })).toBe("Workspace");
  });
});

describe("ownerBillingWorkspaceIds", () => {
  test("includes the original account and the extra workspace so Extra Seats checkout metadata can match either id", () => {
    expect(ownerBillingWorkspaceIds("user_1", "ws_extra").sort()).toEqual(["user_1", "ws_extra"]);
    expect(ownerBillingWorkspaceIds("user_1")).toEqual(["user_1"]);
  });
});

// Settings hands the workspace to the browser, where a teammate can read it.
test("a teammate gets what the plan includes, not what the owner pays or told us", () => {
  const workspace = {
    id: "w", ownerId: "owner", name: "Acme", settings: { dailyInviteLimit: 10 },
    onboarding: { source: "Google", role: "Founder", companySize: "2-10", goal: "sell" },
    billing: {
      provider: "appsumo", plan: "lifetime", status: "active", updatedAt: "2026-12-01",
      extraLinkedInSeats: 2, appsumoTier: 3, appsumoLicenseKey: "key", payerEmail: "owner@example.com",
      seatMembershipId: "mem", extraSeatMonthlyUsd: 80, currentPeriodEnd: "2027-01-01",
      cancelOffer: { price: "$24.50", fullPrice: "$49", renewsAt: "2027-01-01", usedAt: "2026-12-01" },
    },
  } as unknown as Workspace;
  expect(workspaceForTeammate(workspace)).toEqual({
    id: "w", ownerId: "owner", name: "Acme", settings: workspace.settings,
    billing: {
      provider: "appsumo", plan: "lifetime", status: "active", updatedAt: "2026-12-01",
      extraLinkedInSeats: 2, appsumoTier: 3,
    },
  } as Workspace);
});
