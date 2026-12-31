import { afterAll, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import { NextRequest } from "next/server";
import { authPath, authReturnUrl } from "@/lib/auth-return";

const promo = {
  id: "plan_offer",
  plan_type: "renewal",
  currency: "usd",
  initial_price: 49,
  trial_period_days: 60,
  renewal_price: 49,
  billing_period: 30,
  expiration_days: null,
};
const monthly = { ...promo, id: "plan_monthly", initial_price: 0, trial_period_days: null };
const purchaseUrl = "https://whop.com/checkout/example";
const whopCheckout = (plan: typeof promo | typeof monthly | null) => ({ mode: "payment", plan, purchase_url: purchaseUrl });
const promoPlanId = mock((): string | undefined => promo.id);
const create = mock(async () => whopCheckout(promo));
const track = mock(async () => {});
let userId: string | null = "new-buyer";
let billing: { plan: string; status: string } | undefined;

mock.module("server-only", () => ({}));
mock.module("@/lib/runtime-mode", () => ({ isLocalMode: () => false }));
mock.module("@/lib/server/runtime-config", () => ({ getAppBaseUrl: () => "https://omentir.test" }));
mock.module("@/lib/server/auth", () => ({
  auth: async () => ({ userId }),
  currentUser: async () => null,
}));
mock.module("@/lib/server/active-workspace", () => ({ resolveOwnedActiveWorkspace: async () => ({ billing }) }));
mock.module("@/lib/posthog-server", () => ({ capturePostHogEvent: track }));
mock.module("@/lib/server/whop", () => ({
  PRO_PROMO_ON: true,
  isChristmasLinkLive: () => false,
  getProPromoPlanId: promoPlanId,
  getWhopCheckoutPlanId: async () => monthly.id,
  getWhopClient: () => ({ checkoutConfigurations: { create } }),
}));

const { GET } = await import("./route");
const checkout = (search = "?plan=solo", headers?: Record<string, string>) =>
  GET(new NextRequest(`https://omentir.test/checkout${search}`, { headers }));

beforeEach(() => {
  setSystemTime(new Date("2027-01-01T12:00:00Z"));
  userId = "new-buyer";
  billing = undefined;
  create.mockClear();
  track.mockClear();
});
afterAll(() => {
  setSystemTime();
  mock.restore();
});

test("the normal Pro button sends new buyers to the two-month Whop plan", async () => {
  const response = await checkout();
  expect(response.headers.get("location")).toBe(purchaseUrl);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({
    plan_id: promo.id,
    metadata: expect.objectContaining({ promo: "new-year-2027", plan: "solo" }),
  }));
  expect(track).toHaveBeenCalledTimes(1);
});

test("a missing offer setting stops checkout before Whop can sell the regular month", async () => {
  promoPlanId.mockReturnValueOnce(undefined);
  expect((await checkout()).status).toBe(502);
  expect(create).not.toHaveBeenCalled();
});

test("a usable Whop URL with different terms must never reach the buyer", async () => {
  for (const plan of [
    null,
    monthly,
    { ...promo, id: "plan_other" },
    { ...promo, plan_type: "one_time" },
    { ...promo, initial_price: 0 },
    { ...promo, trial_period_days: null },
    { ...promo, trial_period_days: 30 },
    { ...promo, renewal_price: 99 },
    { ...promo, billing_period: 60 },
    { ...promo, currency: "eur" },
  ]) {
    create.mockResolvedValueOnce(whopCheckout(plan));
    const response = await checkout();
    expect(response.status).toBe(502);
    expect(response.headers.has("location")).toBe(false);
  }
  expect(track).not.toHaveBeenCalled();
});

test("after the offer ends a normal monthly checkout still works", async () => {
  setSystemTime(new Date("2027-01-08T00:00:00Z"));
  create.mockResolvedValueOnce(whopCheckout(monthly));
  expect((await checkout()).headers.get("location")).toBe(purchaseUrl);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ plan_id: monthly.id }));
});

// Signing in used to drop the plan: the buyer landed on the dashboard and never saw Whop.
test("someone who is signed out comes back to the same checkout after signing in", async () => {
  userId = null;
  for (const search of ["?plan=solo", "?plan=solo&promo=christmas"]) {
    const signup = new URL((await checkout(search)).headers.get("location")!);
    expect(signup.pathname).toBe("/signup");
    const next = signup.searchParams.get("next");
    expect(authReturnUrl(next, "/onboarding")).toBe(`/checkout${search}`);
    // Google returns through /sso-callback, and the page can switch to /login.
    for (const page of ["/login", "/sso-callback"] as const) {
      expect(new URL(authPath(page, next), signup).searchParams.get("next")).toBe(next);
    }
  }
  expect(create).not.toHaveBeenCalled();
});

// Signed out, a past customer is shown the offer. Charging them the regular
// month after they sign in would break what the page promised.
test("everyone without an active plan gets the offer at Whop, whether or not they were a customer before", async () => {
  for (const status of [undefined, "pending", "cancelled", "expired", "suspended"]) {
    billing = status ? { plan: "solo", status } : undefined;
    expect((await checkout()).headers.get("location")).toBe(purchaseUrl);
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ plan_id: promo.id }));
  }
});

// Signed out, the page cannot tell a subscriber from a new visitor, so they can press Get Pro too.
test("a subscriber who signs in on the way to checkout is never sold a second membership", async () => {
  for (const date of ["2027-01-01T12:00:00Z", "2027-02-01T00:00:00Z"]) {
    setSystemTime(new Date(date));
    for (const plan of ["solo", "lifetime", "enterprise"]) {
      billing = { plan, status: "active" };
      expect((await checkout()).headers.get("location")).toBe("https://omentir.test/overview");
    }
  }
  expect(create).not.toHaveBeenCalled();
});

// The app router fetches this URL after Google sign-in, fails to follow the
// redirect to Whop, then opens it as a page. Both used to count as checkouts.
test("a background fetch of checkout creates nothing, so one buyer never counts as two", async () => {
  const fetched = await checkout("?plan=solo", { "sec-fetch-dest": "empty" });
  expect(fetched.ok).toBe(true);
  expect(fetched.headers.has("location")).toBe(false);
  expect(create).not.toHaveBeenCalled();
  expect(track).not.toHaveBeenCalled();
  expect((await checkout("?plan=solo", { "sec-fetch-dest": "document" })).headers.get("location")).toBe(purchaseUrl);
  expect(create).toHaveBeenCalledTimes(1);
});

test("a browser that has signed in before is asked to log in, and still comes back to checkout", async () => {
  userId = null;
  const page = async (distinctId: string) => {
    const cookie = `ph_phc_test_posthog=${encodeURIComponent(JSON.stringify({ distinct_id: distinctId }))}`;
    return new URL((await checkout("?plan=solo", { cookie })).headers.get("location")!);
  };
  const login = await page("user_123");
  expect(login.pathname).toBe("/login");
  expect(login.searchParams.get("next")).toBe("/checkout?plan=solo");
  expect((await page("0199-anonymous")).pathname).toBe("/signup");
});
