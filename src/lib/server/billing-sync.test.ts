import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type { Workspace, WorkspaceBilling } from "./types";

// Who may claim a Whop purchase when billing sync finds an unpaid workspace.
// Whop is searched by email, so the emails searched decide whose plan this
// workspace gets. Anyone can type any address as their notification email in
// Settings, so only addresses Clerk has verified may be searched: otherwise
// typing a paying customer's email activates Pro for free. Whop, Clerk and
// Firestore are in-memory stand-ins.

mock.module("server-only", () => ({}));

const PAYING_CUSTOMER = "payer@customer.com";
const PAYING_CUSTOMER_MEMBERSHIP = {
  memberId: "mem_victim",
  membershipId: "mship_victim",
  plan: "solo" as const,
  payerEmail: PAYING_CUSTOMER,
  currentPeriodEnd: "2027-01-01T00:00:00.000Z",
};

// Whop memberships by the buyer's Whop email.
let whopMembershipsByEmail = new Map<string, typeof PAYING_CUSTOMER_MEMBERSHIP>();
let signedInUser: unknown = null;
const whopEmailLookups: string[] = [];
const seatLookups: Array<{ emails?: Array<string | null | undefined> }> = [];
const billingWrites: Array<{ workspaceId: string; billing: Partial<WorkspaceBilling> }> = [];

mock.module("./auth", () => ({
  currentUser: async () => signedInUser,
}));
mock.module("./whop", () => ({
  findActiveWhopMembershipByEmail: async (email: string) => {
    whopEmailLookups.push(email);
    return whopMembershipsByEmail.get(email) ?? null;
  },
  findActiveLinkedInSeatMembership: async (input: { emails?: Array<string | null | undefined> }) => {
    seatLookups.push(input);
    return null;
  },
  cancelWhopSeatMembership: async () => undefined,
}));
mock.module("./data", () => ({
  logAutomationRun: async () => undefined,
  ownerWorkspaceForBilling: async (workspace: Workspace) => workspace,
  updateWorkspaceBilling: async (workspaceId: string, billing: Partial<WorkspaceBilling>) => {
    billingWrites.push({ workspaceId, billing });
    return { ...billing, updatedAt: "now" };
  },
  updateWorkspaceLinkedInSeats: async () => {
    throw new Error("No seat write expected: the seat lookup finds nothing.");
  },
}));

const { syncWorkspaceBillingIfInactive, syncWorkspaceLinkedInSeatsFromWhop } = await import(
  "./billing-sync"
);

// Local mode skips billing sync entirely, which would hide what is tested here.
const savedRunLocally = process.env.RUN_LOCALLY;
beforeAll(() => {
  delete process.env.RUN_LOCALLY;
});
afterAll(() => {
  if (savedRunLocally === undefined) delete process.env.RUN_LOCALLY;
  else process.env.RUN_LOCALLY = savedRunLocally;
});

beforeEach(() => {
  whopMembershipsByEmail = new Map([[PAYING_CUSTOMER, PAYING_CUSTOMER_MEMBERSHIP]]);
  signedInUser = null;
  whopEmailLookups.length = 0;
  seatLookups.length = 0;
  billingWrites.length = 0;
});

// The shape Clerk's backend returns: each address carries its verification.
function clerkUser(addresses: Array<{ email: string; status: string }>) {
  const emailAddresses = addresses.map(({ email, status }, index) => ({
    id: `idn_${index}`,
    emailAddress: email,
    verification: { status, strategy: "email_code" },
  }));
  return {
    id: "user_attacker",
    primaryEmailAddress: emailAddresses[0] ?? null,
    emailAddresses,
  };
}

function workspace(patch: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws_attacker",
    ownerId: "ws_attacker",
    name: "Workspace",
    createdAt: "now",
    updatedAt: "now",
    settings: {} as Workspace["settings"],
    ...patch,
  };
}

describe("syncWorkspaceBillingIfInactive", () => {
  test("a notification email set to a paying customer's address does not activate the workspace", async () => {
    signedInUser = clerkUser([{ email: "attacker@example.com", status: "verified" }]);
    const unpaid = workspace({ notificationEmail: PAYING_CUSTOMER });

    const result = await syncWorkspaceBillingIfInactive(unpaid);

    expect(billingWrites).toEqual([]);
    expect(result).toBe(unpaid);
    expect(whopEmailLookups).not.toContain(PAYING_CUSTOMER);
  });

  test("a payer email already stored on the workspace does not reactivate it", async () => {
    // An earlier version of this sync copied the payer email of whatever Whop
    // membership the notification email matched, so a stored payer email may
    // belong to someone else. Trusting it would keep an exploited workspace
    // paid after its billing expired.
    signedInUser = clerkUser([{ email: "attacker@example.com", status: "verified" }]);
    const expired = workspace({
      billing: { provider: "whop", plan: "solo", status: "expired", payerEmail: PAYING_CUSTOMER, updatedAt: "now" },
    });

    await syncWorkspaceBillingIfInactive(expired);

    expect(billingWrites).toEqual([]);
    expect(whopEmailLookups).not.toContain(PAYING_CUSTOMER);
  });

  test("an address added to the Clerk account but never verified does not count", async () => {
    // Clerk lets anyone add an address to their account before proving they
    // own it, which would be the same bypass one step removed.
    signedInUser = clerkUser([
      { email: "attacker@example.com", status: "verified" },
      { email: PAYING_CUSTOMER, status: "unverified" },
    ]);

    await syncWorkspaceBillingIfInactive(workspace());

    expect(billingWrites).toEqual([]);
    expect(whopEmailLookups).toEqual(["attacker@example.com"]);
  });

  test("a user without verification data claims nothing (fails closed)", async () => {
    // The local-mode user from auth.ts has no verification field.
    signedInUser = {
      id: "local",
      primaryEmailAddress: { id: "local-email", emailAddress: PAYING_CUSTOMER },
      emailAddresses: [{ id: "local-email", emailAddress: PAYING_CUSTOMER }],
    };

    await syncWorkspaceBillingIfInactive(workspace());

    expect(billingWrites).toEqual([]);
    expect(whopEmailLookups).toEqual([]);
  });

  test("a buyer who paid on Whop with their verified login email is activated", async () => {
    // The reason this sync exists: a paid buyer whose webhook never landed
    // must not be stuck behind the paywall.
    signedInUser = clerkUser([{ email: "Payer@Customer.com", status: "verified" }]);

    const result = await syncWorkspaceBillingIfInactive(workspace({ id: "ws_buyer", ownerId: "ws_buyer" }));

    expect(billingWrites).toEqual([
      {
        workspaceId: "ws_buyer",
        billing: {
          provider: "whop",
          plan: "solo",
          status: "active",
          payerEmail: PAYING_CUSTOMER,
          currentPeriodEnd: PAYING_CUSTOMER_MEMBERSHIP.currentPeriodEnd,
        },
      },
    ]);
    expect(result.billing?.status).toBe("active");
  });
});

describe("syncWorkspaceLinkedInSeatsFromWhop", () => {
  test("Extra Seats are searched by verified login emails only, never the notification or payer email", async () => {
    // Matching someone else's Extra Seats membership would give this workspace
    // their LinkedIn accounts, and the sync cancels memberships it treats as
    // duplicates, so a wrong match can also end another customer's seats.
    const user = clerkUser([
      { email: "owner@example.com", status: "verified" },
      { email: "pending@example.com", status: "unverified" },
    ]);
    const paid = workspace({
      notificationEmail: PAYING_CUSTOMER,
      billing: { provider: "whop", plan: "solo", status: "active", payerEmail: "other@customer.com", updatedAt: "now" },
    });

    await syncWorkspaceLinkedInSeatsFromWhop(paid, user as never);

    expect(seatLookups).toHaveLength(1);
    expect(seatLookups[0].emails).toEqual(["owner@example.com"]);
  });
});
