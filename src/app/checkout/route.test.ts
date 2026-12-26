import { afterAll, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import { NextRequest } from "next/server";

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

mock.module("server-only", () => ({}));
mock.module("@/lib/runtime-mode", () => ({ isLocalMode: () => false }));
mock.module("@/lib/server/runtime-config", () => ({ getAppBaseUrl: () => "https://omentir.test" }));
mock.module("@/lib/server/auth", () => ({
  auth: async () => ({ userId: "new-buyer" }),
  currentUser: async () => null,
}));
mock.module("@/lib/server/active-workspace", () => ({ resolveOwnedActiveWorkspace: async () => ({}) }));
mock.module("@/lib/posthog-server", () => ({ capturePostHogEvent: track }));
mock.module("@/lib/server/whop", () => ({
  PRO_PROMO_ON: true,
  isChristmasLinkLive: () => false,
  getProPromoPlanId: promoPlanId,
  getWhopCheckoutPlanId: async () => monthly.id,
  getWhopClient: () => ({ checkoutConfigurations: { create } }),
}));

const { GET } = await import("./route");
const checkout = () => GET(new NextRequest("https://omentir.test/checkout?plan=solo"));

beforeEach(() => {
  setSystemTime(new Date("2027-01-01T12:00:00Z"));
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
