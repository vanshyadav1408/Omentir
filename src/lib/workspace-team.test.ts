import { describe, expect, test } from "bun:test";
import {
  inviteIsOpen,
  isTeamEmail,
  normalizeTeamEmail,
  teamHasRoomFor,
  teamMemberLimit,
  teammateAccess,
  teamSeatsUsed,
} from "./workspace-team";
import type { WorkspaceBilling } from "./server/types";

const appSumo = (tier: number): WorkspaceBilling => ({
  provider: "appsumo",
  plan: "lifetime",
  status: "active",
  appsumoTier: tier,
  updatedAt: "2026-12-15T00:00:00.000Z",
});
const monthly: WorkspaceBilling = {
  provider: "whop",
  plan: "solo",
  status: "active",
  updatedAt: "2026-12-15T00:00:00.000Z",
};

describe("team seats", () => {
  test("AppSumo tiers sell 1, 3 and 10 seats with the owner counted, as the listing says", () => {
    expect(teamMemberLimit(appSumo(1))).toBe(1);
    expect(teamMemberLimit(appSumo(2))).toBe(3);
    expect(teamMemberLimit(appSumo(3))).toBe(10);
  });

  test("monthly plans have no seat cap, because every teammate pays for a plan of their own", () => {
    expect(teamMemberLimit(monthly)).toBe(Number.POSITIVE_INFINITY);
    expect(teamMemberLimit(undefined)).toBe(Number.POSITIVE_INFINITY);
  });

  test("an old Whop lifetime plan is not an AppSumo license and gets no seat cap", () => {
    expect(teamMemberLimit({ provider: "whop", plan: "lifetime", appsumoTier: 3 })).toBe(
      Number.POSITIVE_INFINITY,
    );
  });

  test("the Solo tier has no room for anyone but the owner", () => {
    expect(teamHasRoomFor({ limit: 1, emails: [], email: "a@x.com" })).toBe(false);
  });

  test("the Team tier fits two people besides the owner, and pending invites hold a seat", () => {
    expect(teamHasRoomFor({ limit: 3, emails: ["a@x.com"], email: "b@x.com" })).toBe(true);
    expect(teamHasRoomFor({ limit: 3, emails: ["a@x.com", "b@x.com"], email: "c@x.com" })).toBe(
      false,
    );
  });

  test("one person in two workspaces takes one seat, so re-inviting them never hits the cap", () => {
    const emails = ["a@x.com", "A@X.com ", "b@x.com"];
    expect(teamSeatsUsed(emails)).toBe(3);
    expect(teamHasRoomFor({ limit: 3, emails, email: "a@x.com" })).toBe(true);
  });
});

describe("teammate access", () => {
  test("on a monthly plan a teammate without a paid plan of their own is kept out", () => {
    expect(
      teammateAccess({ ownerBilling: monthly, ownerPlanActive: true, memberPlanActive: false }),
    ).toBe("needs_own_plan");
    expect(
      teammateAccess({ ownerBilling: monthly, ownerPlanActive: true, memberPlanActive: true }),
    ).toBe("ok");
  });

  test("on an AppSumo license the seat is paid for, so the teammate needs no plan", () => {
    expect(
      teammateAccess({ ownerBilling: appSumo(2), ownerPlanActive: true, memberPlanActive: false }),
    ).toBe("ok");
  });

  test("when the owner's plan lapses nobody gets in, even a teammate who pays", () => {
    expect(
      teammateAccess({ ownerBilling: monthly, ownerPlanActive: false, memberPlanActive: true }),
    ).toBe("owner_plan_inactive");
  });
});

describe("invites", () => {
  test("only a pending invite before its expiry can be accepted", () => {
    const now = new Date("2026-12-15T00:00:00.000Z");
    expect(inviteIsOpen({ status: "pending", expiresAt: "2026-12-20T00:00:00.000Z" }, now)).toBe(true);
    expect(inviteIsOpen({ status: "pending", expiresAt: "2026-12-14T00:00:00.000Z" }, now)).toBe(false);
    expect(inviteIsOpen({ status: "revoked", expiresAt: "2026-12-20T00:00:00.000Z" }, now)).toBe(false);
    expect(inviteIsOpen({ status: "accepted", expiresAt: "2026-12-20T00:00:00.000Z" }, now)).toBe(false);
  });

  test("addresses are compared without case or surrounding spaces", () => {
    expect(normalizeTeamEmail("  Sam@Example.COM ")).toBe("sam@example.com");
    expect(isTeamEmail("sam@example.com")).toBe(true);
    expect(isTeamEmail("sam@example")).toBe(false);
    expect(isTeamEmail("not an email")).toBe(false);
  });
});
