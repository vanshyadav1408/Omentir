import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { firestore, resetFirestore, seed, stored } from "@/lib/server/test-firestore";
import type { WorkspaceBilling } from "@/lib/server/types";
import { LAPSED_PLAN_DISCONNECT_GRACE_MS, shouldPurgeLinkedInAccounts } from "@/lib/linkedin-billing-purge";

// What a plan or seat purchase ending at Whop does to a customer. The real
// webhook, billing and data layer run on invented memberships.
const ENV = {
  WHOP_SOLO_PLAN_ID: "plan_solo",
  WHOP_COMPANY_ID: "biz_test",
  WHOP_LINKEDIN_SEATS_PRODUCT_ID: "prod_seats",
  RUN_LOCALLY: undefined,
};
const saved = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));
for (const [key, value] of Object.entries(ENV)) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

type Membership = { id: string; status: string; product: { id: string; title?: string }; [key: string]: unknown };
let atWhop: Membership[] = [];
const cancelledAtWhop: string[] = [];
const deletedSessions: string[] = [];
const user = {
  id: "owner",
  primaryEmailAddress: null,
  emailAddresses: [{ emailAddress: "buyer@example.com", verification: { status: "verified" } }],
};

mock.module("server-only", () => ({}));
mock.module("@whop/sdk", () => ({
  Whop: class {
    webhooks = { unwrap: (body: string) => JSON.parse(body) };
    memberships = {
      list: async (query: { statuses: string[]; product_ids?: string[] }) => ({
        data: atWhop.filter(
          (item) =>
            query.statuses.includes(item.status) &&
            (query.product_ids ? query.product_ids.includes(item.product.id) : item.product.id !== "prod_seats"),
        ),
      }),
      retrieve: async (id: string) => atWhop.find((item) => item.id === id),
      cancel: async (id: string) => {
        cancelledAtWhop.push(id);
        atWhop = atWhop.map((item) => (item.id === id ? { ...item, status: "canceled" } : item));
      },
    };
    members = {
      list: async () => ({ data: [{ id: "mber_1", user: { id: "user_whop", email: "buyer@example.com" } }] }),
    };
    payments = { list: async () => ({ data: [] }), retrieve: async () => ({}) };
    plans = { retrieve: async () => ({ renewal_price: 80 }) };
  },
}));
mock.module("@clerk/nextjs/server", () => ({ clerkClient: async () => ({}) }));
mock.module("@/lib/server/auth", () => ({ currentUser: async () => user, auth: async () => ({ userId: user.id }) }));
mock.module("@/lib/posthog-server", () => ({ capturePostHogEvent: async () => undefined, revenueFromWhopPayment: () => 49 }));
mock.module("@/lib/server/mailing-list", () => ({ syncMailingListPlan: async () => undefined }));
const firebase = { ...(await import("@/lib/server/firebase")) };
mock.module("@/lib/server/firebase", () => ({ ...firebase, getDb: () => firestore }));
mock.module("@/lib/server/linkedin", () => ({
  deleteLinkedInAccount: async (id: string) => void deletedSessions.push(id),
  retrieveOwnLinkedInProfile: async () => null,
}));

const { NextRequest } = await import("next/server");
const { POST } = await import("./route");
const { syncWorkspaceLinkedInSeatsFromWhop } = await import("@/lib/server/billing-sync");
const { getWorkspace } = await import("@/lib/server/data");

afterAll(() => {
  mock.restore();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const plan = (id: string, status = "active"): Membership => ({
  id,
  status,
  plan: { id: "plan_solo" },
  product: { id: "prod_pro" },
  metadata: { workspaceId: "owner", plan: "solo" },
  user: { id: "user_whop", email: "buyer@example.com" },
});
const seats = (id: string, count: number, boughtAt = "2026-10-01T00:00:00.000Z"): Membership => ({
  ...plan(id),
  created_at: boughtAt,
  plan: { id: `plan_${id}`, title: `Extra Seats (${count})` },
  product: { id: "prod_seats", title: "Omentir Extra Seats" },
  metadata: { workspaceId: "owner", kind: "linkedin_seats", extraSeats: String(count) },
});

function customer(billing: Partial<WorkspaceBilling>, linkedInAccounts: number) {
  const at = "2026-10-01T00:00:00.000Z";
  seed("workspaces", "owner", {
    id: "owner", ownerId: "owner", name: "Workspace", createdAt: at, updatedAt: at, settings: {},
    billing: { provider: "whop", plan: "solo", status: "active", updatedAt: at, ...billing },
  });
  for (let index = 0; index < linkedInAccounts; index += 1) {
    seed("linkedinAccounts", `li${index}`, {
      id: `li${index}`, workspaceId: "owner", accountId: `own_ACoAA${index}`, displayName: `Sender ${index}`,
      status: "connected", createdAt: `2026-10-0${index + 1}T00:00:00.000Z`, updatedAt: at,
    });
  }
}

async function whopSends(type: string, data: unknown) {
  const response = await POST(
    new NextRequest("https://example.com/api/webhooks/whop", { method: "POST", body: JSON.stringify({ type, data }) }),
  );
  expect(response.status).toBe(200);
}

const billing = () => stored<{ billing: WorkspaceBilling }>("workspaces", "owner")!.billing;
const connected = () =>
  [0, 1, 2, 3].filter((index) => stored<{ status: string }>("linkedinAccounts", `li${index}`)?.status === "connected").length;

beforeEach(() => {
  resetFirestore();
  atWhop = [];
  cancelledAtWhop.length = 0;
  deletedSessions.length = 0;
});

test("LinkedIn stays connected for the 7 days we promise after a plan ends", async () => {
  customer({}, 1);
  await whopSends("membership.deactivated", plan("mem_1", "canceled"));

  expect(billing().status).toBe("cancelled");
  expect(connected()).toBe(1);
  expect(deletedSessions).toEqual([]);
  const ended = Date.parse(billing().updatedAt);
  expect(shouldPurgeLinkedInAccounts(billing(), ended + LAPSED_PLAN_DISCONNECT_GRACE_MS - 1)).toBe(false);
  expect(shouldPurgeLinkedInAccounts(billing(), ended + LAPSED_PLAN_DISCONNECT_GRACE_MS)).toBe(true);
});

test("extra seats that end with the plan do not disconnect their accounts early", async () => {
  customer({ extraLinkedInSeats: 2, seatMembershipId: "seats_1" }, 3);
  await whopSends("membership.deactivated", plan("mem_1", "canceled"));
  await whopSends("membership.deactivated", seats("seats_1", 2));

  expect(billing().extraLinkedInSeats).toBe(0);
  expect(connected()).toBe(3);
});

test("a plan bought again without the seats keeps only the accounts it pays for", async () => {
  customer({ status: "cancelled" }, 3);
  await whopSends("membership.activated", plan("mem_2"));

  expect(billing().status).toBe("active");
  expect(connected()).toBe(1);
});

test("seats that end while the plan goes on still disconnect the extra accounts", async () => {
  customer({ extraLinkedInSeats: 2, seatMembershipId: "seats_1" }, 3);
  await whopSends("membership.deactivated", seats("seats_1", 2));

  expect(connected()).toBe(1);
});

test("an old plan running out does not switch off the one bought since", async () => {
  customer({ extraLinkedInSeats: 1, seatMembershipId: "seats_1" }, 2);
  atWhop = [plan("mem_new"), plan("mem_old", "canceled")];
  await whopSends("membership.deactivated", plan("mem_old", "canceled"));

  expect(billing().status).toBe("active");
  expect(cancelledAtWhop).toEqual([]);
  expect(connected()).toBe(2);
});

test("a plan the same buyer holds for another Omentir login does not keep this one alive", async () => {
  customer({}, 1);
  atWhop = [{ ...plan("mem_other"), metadata: { workspaceId: "another_login" } }];
  await whopSends("membership.deactivated", plan("mem_1", "canceled"));

  expect(billing().status).toBe("cancelled");
});

test("opening Settings right after cutting seats cancels neither plan, and the webhook ends the old one", async () => {
  customer({ extraLinkedInSeats: 3, seatMembershipId: "seats_3", extraSeatMonthlyUsd: 120 }, 4);
  const bought = seats("seats_2", 2, new Date().toISOString());
  atWhop = [bought, seats("seats_3", 3)];
  await syncWorkspaceLinkedInSeatsFromWhop(await getWorkspace("owner"));
  expect(cancelledAtWhop).toEqual([]);

  await whopSends("payment.succeeded", { ...bought, id: "pay_1", membership: { id: "seats_2" } });
  await syncWorkspaceLinkedInSeatsFromWhop(await getWorkspace("owner"));
  expect(cancelledAtWhop).toEqual(["seats_3"]);
  expect(billing().extraLinkedInSeats).toBe(2);
  expect(connected()).toBe(3);
});

test("a replacement plan must survive the next billing purge after the old plan ends", async () => {
  const { shouldMarkBillingExpired } = await import("@/lib/linkedin-billing-purge");
  customer({ currentPeriodEnd: "2026-12-27T12:00:00.000Z" }, 1);
  atWhop = [
    { ...plan("mem_new"), renewal_period_end: "2027-01-20T12:00:00.000Z" },
    plan("mem_old", "canceled"),
  ];
  await whopSends("membership.deactivated", plan("mem_old", "canceled"));
  expect(billing().status).toBe("active");
  expect(shouldMarkBillingExpired(billing(), Date.parse("2026-12-28T00:00:00Z"))).toBe(false);
});

test("the grace week applies when seats and plan end together and Whop delivers seats first", async () => {
  const justEnded = new Date(Date.now() - 1000).toISOString();
  customer({ extraLinkedInSeats: 2, seatMembershipId: "seats_1", currentPeriodEnd: justEnded }, 3);
  await whopSends("membership.deactivated", seats("seats_1", 2));
  await whopSends("membership.deactivated", plan("mem_1", "canceled"));
  expect(connected()).toBe(3);
});
