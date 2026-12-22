import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

// Settings > Cancel plan stops a real subscription. It must only ever touch a
// plan this login bought, must leave the paid period intact, and must not say
// "cancelled" when Whop is still going to charge. The real Whop module runs
// here against a fake Whop API; Clerk and Firestore are in-memory stand-ins.

mock.module("server-only", () => ({}));

type FakeMembership = {
  id: string;
  planId: string;
  email: string;
  metadata?: Record<string, unknown>;
};

let memberships: FakeMembership[] = [];
let payerEmail: string | undefined;
let patchResponse: (id: string) => Response;
const writes: Array<{ method: string; path: string; body: unknown }> = [];
let writeApiVersion: string | null = null;

mock.module("./auth", () => ({
  currentUser: async () => {
    const address = { emailAddress: "me@example.com", verification: { status: "verified" } };
    return { primaryEmailAddress: address, emailAddresses: [address] };
  },
}));
mock.module("./data", () => ({
  getWorkspace: async () => ({ billing: { payerEmail } }),
  logAutomationRun: async () => undefined,
  ownerWorkspaceForBilling: async () => null,
  updateWorkspaceBilling: async () => null,
  updateWorkspaceLinkedInSeats: async () => null,
}));

const env = {
  WHOP_API_KEY: "test-key",
  WHOP_COMPANY_ID: "test-company",
  WHOP_SOLO_PLAN_ID: "plan_" + "solo",
  WHOP_LIFETIME_PLAN_ID: "plan_" + "lifetime",
};
const savedEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
Object.assign(process.env, env);

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const method = (init?.method || "GET").toUpperCase();
  const page = { end_cursor: null, start_cursor: null, has_next_page: false, has_previous_page: false };
  if (method !== "GET") {
    writeApiVersion = new Headers(init?.headers).get("Api-Version-Date");
    writes.push({ method, path: url.pathname, body: JSON.parse(String(init?.body ?? "null")) });
    return patchResponse(url.pathname.split("/").pop()!);
  }
  if (url.pathname.endsWith("/members")) {
    const email = url.searchParams.get("query")!;
    const known = memberships.some((item) => item.email === email);
    return Response.json({
      data: known ? [{ id: `member ${email}`, user: { id: `user ${email}`, email } }] : [],
      page_info: page,
    });
  }
  return Response.json({
    data: memberships
      .filter((item) => url.search.includes(encodeURIComponent(`user ${item.email}`)) || url.searchParams.getAll("user_ids[]").includes(`user ${item.email}`))
      .map((item) => ({
        id: item.id,
        plan: { id: item.planId },
        metadata: item.metadata ?? {},
        user: { id: `user ${item.email}`, email: item.email },
        member: { id: `member ${item.email}` },
      })),
    page_info: page,
  });
}) as typeof fetch;

const { cancelOwnPlan } = await import("./plan-cancellation");

afterAll(() => {
  globalThis.fetch = realFetch;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(() => {
  memberships = [];
  payerEmail = undefined;
  writes.length = 0;
  patchResponse = (id) =>
    Response.json({ id, status: "active", cancel_at_period_end: true, current_period_end: "2027-01-20T00:00:00Z" });
});

const solo = env.WHOP_SOLO_PLAN_ID;

describe("cancelOwnPlan", () => {
  test("schedules the end of the paid period and never calls the endpoint that ends access now", async () => {
    memberships = [{ id: "mine", planId: solo, email: "me@example.com" }];

    expect(await cancelOwnPlan("me")).toEqual({ endsAt: "2027-01-20T00:00:00Z" });
    expect(writes).toEqual([
      { method: "PATCH", path: "/api/v1/memberships/mine", body: { cancel_at_period_end: true } },
    ]);
    // The SDK's own default version is older than this field.
    expect(writeApiVersion).toBe("2026-12-19");
  });

  test("a stored payer email does not let a login cancel somebody else's plan", async () => {
    payerEmail = "victim@example.com";
    memberships = [{ id: "theirs", planId: solo, email: "victim@example.com" }];

    await expect(cancelOwnPlan("me")).rejects.toThrow("No active monthly plan");
    expect(writes).toEqual([]);
  });

  test("a buyer who paid with another email is recognised by the workspace id from checkout", async () => {
    payerEmail = "work@example.com";
    memberships = [
      { id: "mine", planId: solo, email: "work@example.com", metadata: { workspaceId: "me" } },
    ];

    await cancelOwnPlan("me");
    expect(writes.map((write) => write.path)).toEqual(["/api/v1/memberships/mine"]);
  });

  test("a plan bought for another Omentir login is left alone, even under the same email", async () => {
    memberships = [
      { id: "other-login", planId: solo, email: "me@example.com", metadata: { workspaceId: "someone-else" } },
    ];

    await expect(cancelOwnPlan("me")).rejects.toThrow("No active monthly plan");
    expect(writes).toEqual([]);
  });

  test("two monthly plans are both stopped, and a lifetime purchase is not touched", async () => {
    // Stopping only one would tell the buyer they are done while Whop charges the other.
    memberships = [
      { id: "lifetime", planId: env.WHOP_LIFETIME_PLAN_ID, email: "me@example.com" },
      { id: "first", planId: solo, email: "me@example.com" },
      { id: "second", planId: solo, email: "me@example.com" },
    ];

    await cancelOwnPlan("me");
    expect(writes.map((write) => write.path)).toEqual([
      "/api/v1/memberships/first",
      "/api/v1/memberships/second",
    ]);
  });

  test("fails when Whop answers OK but the plan would still renew", async () => {
    memberships = [{ id: "mine", planId: solo, email: "me@example.com" }];
    patchResponse = (id) => Response.json({ id, status: "active", cancel_at_period_end: false });

    await expect(cancelOwnPlan("me")).rejects.toThrow("did not schedule");
  });
});
