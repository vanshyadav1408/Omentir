import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { change, firestore, hooks, resetFirestore, seed, stored } from "./test-firestore";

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
  cancelAtPeriodEnd?: boolean;
  status?: string;
  manageUrl?: string;
  renewalPeriodEnd?: string;
  details?: Record<string, unknown> | null;
};

let memberships: FakeMembership[] = [];
const paid = {
  membership: { id: "mine" }, user: { email: "me@example.com" },
  status: "paid", substatus: "succeeded", total: 49, billing_reason: "subscription_create",
};
let payments: Record<string, unknown>[];
let onPaymentLookup: (() => void) | undefined;
let patchResponse: (id: string) => Response;
let renewal: Record<string, unknown>;
let applyResponse: () => Response;
let promoResponse: Record<string, unknown>;
let uncancelWorks = true;
let whopDown = false;
const writes: Array<{ method: string; path: string; body: unknown }> = [];
let writeApiVersion: string | null = null;

mock.module("./auth", () => ({
  currentUser: async () => {
    const address = { emailAddress: "me@example.com", verification: { status: "verified" } };
    return { primaryEmailAddress: address, emailAddresses: [address] };
  },
}));
const firebase = await import("./firebase");
mock.module("./firebase", () => ({ ...firebase, getDb: () => firestore }));
const { updateWorkspaceBilling } = await import("./data");

function billing() {
  return stored<{ billing: Record<string, unknown> }>("workspaces", "me")!.billing;
}

function setBilling(patch: Record<string, unknown>) {
  change("workspaces", "me", { billing: { ...billing(), ...patch } });
}

const env = {
  WHOP_API_KEY: "test-key",
  WHOP_COMPANY_ID: "test-company",
  WHOP_SOLO_PLAN_ID: "plan_" + "solo",
  WHOP_LIFETIME_PLAN_ID: "plan_" + "lifetime",
  WHOP_CANCEL_OFFER_CODE: "test-half-off",
};
const savedEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
Object.assign(process.env, env);

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (whopDown) return Response.json({ error: "Unavailable" }, { status: 404 });
  const url = new URL(input instanceof Request ? input.url : String(input));
  const method = (init?.method || "GET").toUpperCase();
  const page = { end_cursor: null, start_cursor: null, has_next_page: false, has_previous_page: false };
  if (method !== "GET") {
    writeApiVersion = new Headers(init?.headers).get("Api-Version-Date");
    writes.push({ method, path: url.pathname, body: JSON.parse(String(init?.body ?? "null")) });
    if (url.pathname.endsWith("/promo_codes")) return Response.json(promoResponse);
    if (url.pathname.endsWith("/apply_promo_code")) return applyResponse();
    if (url.pathname.endsWith("/uncancel")) {
      if (uncancelWorks) {
        for (const item of memberships) {
          if (item.id === url.pathname.split("/").at(-2)) item.details = { ...item.details, cancel_at_period_end: false };
        }
      }
      return Response.json({});
    }
    return patchResponse(url.pathname.split("/").pop()!);
  }
  if (/\/memberships\/[^/]+$/.test(url.pathname)) {
    const details = memberships.find((item) => item.id === url.pathname.split("/").at(-1))?.details;
    if (details === null) return Response.json({ error: "Unavailable" }, { status: 404 });
    return Response.json(details ?? renewal);
  }
  if (url.pathname.endsWith("/members")) {
    const email = url.searchParams.get("query")!;
    const known = memberships.some((item) => item.email === email);
    return Response.json({
      data: known ? [{ id: `member ${email}`, user: { id: `user ${email}`, email } }] : [],
      page_info: page,
    });
  }
  if (url.pathname.endsWith("/payments")) {
    onPaymentLookup?.();
    return Response.json({ data: payments, page_info: page });
  }
  // Whop lists a plan set to end under "canceling", never under "active".
  const statuses = url.searchParams.getAll("statuses[]").concat(url.searchParams.getAll("statuses"));
  return Response.json({
    data: memberships
      .filter((item) => statuses.includes(item.status ?? (item.cancelAtPeriodEnd ? "canceling" : "active")))
      .filter((item) => url.search.includes(encodeURIComponent(`user ${item.email}`)) || url.searchParams.getAll("user_ids[]").includes(`user ${item.email}`))
      .map((item) => ({
        id: item.id,
        plan: { id: item.planId },
        metadata: item.metadata ?? {},
        manage_url: item.manageUrl,
        renewal_period_end: item.renewalPeriodEnd,
        cancel_at_period_end: item.cancelAtPeriodEnd ?? false,
        user: { id: `user ${item.email}`, email: item.email },
        member: { id: `member ${item.email}` },
      })),
    page_info: page,
  });
}) as typeof fetch;

const {
  acceptCancelOffer,
  acceptSeatCancelOffer,
  cancelOwnExtraSeats,
  cancelOwnPlan,
  getCancelOffer,
  getExtraSeatBilling,
  getPlanBilling,
  hasRenewingMonthlyPlan,
  resumeOwnExtraSeats,
  resumeOwnPlan,
} = await import("./plan-cancellation");

afterAll(() => {
  globalThis.fetch = realFetch;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(() => {
  memberships = [];
  payments = [paid];
  onPaymentLookup = undefined;
  resetFirestore();
  seed("workspaces", "me", { id: "me", ownerId: "me", billing: { provider: "whop", plan: "solo", status: "active" } });
  writes.length = 0;
  process.env.WHOP_CANCEL_OFFER_CODE = env.WHOP_CANCEL_OFFER_CODE;
  uncancelWorks = true;
  whopDown = false;
  renewal = {
    status: "active",
    cancel_at_period_end: false,
    current_period_end: "2027-01-20T00:00:00Z",
    promo_code_id: null,
    renewal_price: { amount: "49.00", currency: "usd" },
  };
  applyResponse = () => Response.json({ ...renewal, promo_code_id: "promo" });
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
    setBilling({ payerEmail: "victim@example.com" });
    memberships = [{ id: "theirs", planId: solo, email: "victim@example.com" }];

    await expect(cancelOwnPlan("me")).rejects.toThrow("No active monthly plan");
    expect(writes).toEqual([]);
  });

  test("a buyer who paid with another email is recognised by the workspace id from checkout", async () => {
    setBilling({ payerEmail: "work@example.com" });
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

describe("cancel offer", () => {
  const offer = { price: "$24.50", fullPrice: "$49", renewsAt: "2027-01-20T00:00:00Z" };
  beforeEach(() => {
    memberships = [{ id: "mine", planId: solo, email: "me@example.com" }];
  });

  test("looking at the offer changes nothing, taking it discounts the plan and keeps it running", async () => {
    expect(await getCancelOffer("me")).toEqual(offer);
    expect(writes).toEqual([]);

    expect(await acceptCancelOffer("me")).toEqual(offer);
    expect(billing().cancelOffer).toMatchObject(offer);
    expect(writes).toEqual([
      {
        method: "POST",
        path: "/api/v1/memberships/mine/apply_promo_code",
        body: { promo_code: "test-half-off" },
      },
    ]);
  });

  test("works once per account, or cancelling every month would halve the price for good", async () => {
    await acceptCancelOffer("me");
    writes.length = 0;

    // The paid month is over and Whop no longer lists the code.
    expect(await getCancelOffer("me")).toBeNull();
    await expect(acceptCancelOffer("me")).rejects.toThrow("no longer available");
    expect(writes).toEqual([]);
  });

  test("a cancellation and new purchase never reset a used offer or block cancelling the new plan", async () => {
    renewal.current_period_end = "2099-03-18T00:00:00Z";
    const accepted = await acceptCancelOffer("me");
    expect((await getPlanBilling("me"))?.discount).toMatchObject(accepted);
    const plan = { provider: "whop", plan: "solo" } as const;
    await updateWorkspaceBilling("me", { ...plan, status: "cancelled" });
    await updateWorkspaceBilling("me", { ...plan, status: "active" });
    memberships = [{ id: "replacement", planId: solo, email: "me@example.com" }];
    payments = [{ ...paid, membership: { id: "replacement" } }];
    writes.length = 0;

    expect((await getPlanBilling("me"))?.discount).toBeUndefined();
    expect(await getCancelOffer("me")).toBeNull();
    await expect(acceptCancelOffer("me")).rejects.toThrow("no longer available");
    await cancelOwnPlan("me");
    expect(writes.map((write) => write.path)).toEqual(["/api/v1/memberships/replacement"]);
  });

  test("a redemption saved before membership IDs still blocks the offer after its invoice", async () => {
    setBilling({ cancelOffer: { ...offer, renewsAt: "2020-01-01T00:00:00Z", usedAt: "2019-12-12T00:00:00Z" } });
    expect((await getPlanBilling("me"))?.discount).toBeUndefined();
    expect(await getCancelOffer("me")).toBeNull();
    await expect(acceptCancelOffer("me")).rejects.toThrow("no longer available");
    expect(writes).toEqual([]);
  });

  test("an old redemption still counts when only Whop has the receipt", async () => {
    const past = { ...paid, membership: { id: "old" }, promo_code: { code: env.WHOP_CANCEL_OFFER_CODE } };
    payments = [
      paid, { ...past, user: { email: "somebody-else@example.com" } },
      { ...past, promo_code: { code: "welcome" } }, { ...past, status: "open", substatus: "failed" },
    ];
    expect(await getCancelOffer("me")).toEqual(offer);
    payments.push(past);

    expect(await getCancelOffer("me")).toBeNull();
    await expect(acceptCancelOffer("me")).rejects.toThrow("no longer available");
    expect(writes).toEqual([]);
  });

  test("a prepaid trial qualifies, a free start or a charge for another membership does not", async () => {
    renewal.status = "trialing";
    payments = [
      { ...paid, total: 0 }, { ...paid, membership: { id: "seats" } },
      { ...paid, status: "open", substatus: "failed" },
    ];
    expect(await getCancelOffer("me")).toBeNull();
    await expect(acceptCancelOffer("me")).rejects.toThrow("no longer available");
    expect(writes).toEqual([]);
    payments.push(paid);
    expect(await getCancelOffer("me")).toEqual(offer);
  });

  test("two tabs accepting together send only one discount to Whop", async () => {
    const results = await Promise.allSettled([acceptCancelOffer("me"), acceptCancelOffer("me")]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(writes.map((write) => write.path)).toEqual(["/api/v1/memberships/mine/apply_promo_code"]);
    expect(await getCancelOffer("me")).toBeNull();
  });

  test("an acceptance while Whop is loading prevents the other tab from showing a stale offer", async () => {
    onPaymentLookup = () => setBilling({ cancelOffer: { ...offer, usedAt: new Date().toISOString() } });
    expect(await getCancelOffer("me")).toBeNull();
    expect(writes).toEqual([]);
  });

  test("is hidden whenever Whop would refuse it or the price shown would be wrong", async () => {
    const running = renewal;
    for (const change of [
      { promo_code_id: "promo_from_checkout" },
      { cancel_at_period_end: true },
      { status: "past_due" },
      { current_period_end: null },
      { renewal_price: { amount: "0.00", currency: "usd" } },
      { renewal_price: { amount: "4400.00", currency: "inr" } },
      { renewal_price: { amount: "49.00", currency: "eur" } },
      { renewal_price: null },
    ]) {
      renewal = { ...running, ...change };
      expect(await getCancelOffer("me")).toBeNull();
    }
  });

  test("is hidden for two plans, since one would still renew at full price", async () => {
    memberships.push({ id: "second", planId: solo, email: "me@example.com" });
    expect(await getCancelOffer("me")).toBeNull();
  });

  test("never discounts a plan somebody else bought", async () => {
    setBilling({ payerEmail: "victim@example.com" });
    memberships = [{ id: "theirs", planId: solo, email: "victim@example.com" }];

    await expect(acceptCancelOffer("me")).rejects.toThrow("no longer available");
    expect(writes).toEqual([]);
  });

  test("no code set turns the offer off and leaves cancelling alone", async () => {
    delete process.env.WHOP_CANCEL_OFFER_CODE;
    expect(await getCancelOffer("me")).toBeNull();
    expect(await cancelOwnPlan("me")).toEqual({ endsAt: "2027-01-20T00:00:00Z" });
  });

  test("a discount Whop did not apply is not reported as applied or used up", async () => {
    applyResponse = () => Response.json(renewal);
    await expect(acceptCancelOffer("me")).rejects.toThrow("did not apply");
    expect(billing().cancelOffer).toBeUndefined();
    expect(await getCancelOffer("me")).toEqual(offer);
  });

  test("a lost confirmation never exposes a second discount or blocks cancellation", async () => {
    applyResponse = () => {
      renewal.promo_code_id = "promo";
      return Response.json({});
    };
    await expect(acceptCancelOffer("me")).rejects.toThrow("did not apply");
    renewal.promo_code_id = null;
    expect(await getCancelOffer("me")).toBeNull();
    await cancelOwnPlan("me");
    expect(writes.map((write) => write.method)).toEqual(["POST", "PATCH"]);
  });

  test("a failed save after Whop applied the discount cannot sell the same offer again", async () => {
    hooks.beforeWrite = (path, data) => {
      if (path === "workspaces/me" && (data.billing as { cancelOffer?: unknown })?.cancelOffer) {
        throw new Error("Firestore is down");
      }
    };
    expect(await acceptCancelOffer("me")).toEqual(offer);
    hooks.beforeWrite = undefined;
    expect(billing().cancelOffer).toBeUndefined();
    expect(await getCancelOffer("me")).toBeNull();
    await expect(acceptCancelOffer("me")).rejects.toThrow("no longer available");
    expect(writes).toHaveLength(1);
  });
});

describe("Extra Seats cancellation offer", () => {
  const renewsAt = "2099-01-20T00:00:00Z";
  const offer = { price: "$32.50", fullPrice: "$65", renewsAt };

  beforeEach(() => {
    setBilling({ seatMembershipId: "seats", provider: "appsumo", extraLinkedInSeats: 2 });
    renewal = {
      ...renewal,
      current_period_end: renewsAt,
      product_id: "prod_seats",
      variant_id: "plan_seats",
      metadata: { kind: "linkedin_seats", workspaceId: "me" },
      renewal_price: { amount: "65.00", currency: "usd" },
    };
    promoResponse = {
      id: "promo", code: "singleuse", status: "active", product: { id: "prod_seats" },
      amount_off: 0.5, promo_type: "percentage", duration: "once", stock: 1, unlimited_stock: false,
    };
  });

  test("the actual seat price is halved for a single payment only when the buyer accepts", async () => {
    delete process.env.WHOP_CANCEL_OFFER_CODE;
    expect((await getExtraSeatBilling("me"))?.offer).toEqual(offer);
    expect(writes).toEqual([]);
    expect(await acceptSeatCancelOffer("me", offer)).toEqual(offer);
    expect(writes).toEqual([
      {
        method: "POST", path: "/api/v1/promo_codes",
        body: expect.objectContaining({
          product_id: "prod_seats", plan_ids: ["plan_seats"], promo_type: "percentage", amount_off: 50,
          promo_duration_months: 1, stock: 1, unlimited_stock: false, one_per_customer: true,
        }),
      },
      { method: "POST", path: "/api/v1/memberships/seats/apply_promo_code", body: { promo_code: "singleuse" } },
    ]);
    expect(billing().cancelOffer).toBeUndefined();
    renewal = { ...renewal, promo_code_id: "promo", renewal_price: { amount: "32.50", currency: "usd" } };
    expect(await getExtraSeatBilling("me")).toMatchObject({
      offer: null, discount: { price: "$32.50", renewsAt }, monthlyUsd: 65,
    });
    renewal = { ...renewal, promo_code_id: null, renewal_price: { amount: "65", currency: "usd" } };
    await expect(acceptSeatCancelOffer("me", offer)).rejects.toThrow("no longer available");
    expect(writes).toHaveLength(2);
  });

  test("after the discounted invoice the full price returns and the offer stays used", async () => {
    setBilling({ seatCancelOffer: {
      membershipId: "seats", monthlyUsd: 65, price: "$32.50", renewsAt: "2020-01-01T00:00:00Z",
    } });
    const billed = await getExtraSeatBilling("me");
    expect(billed?.discount).toBeUndefined();
    expect(billed?.monthlyUsd).toBe(65);
    expect(billed?.offer).toBeNull();
  });

  test("Pro and seats each have their own offer, and replacement seats never inherit a discounted invoice", async () => {
    setBilling({ cancelOffer: { price: "$24.50", renewsAt } });
    expect((await getExtraSeatBilling("me"))?.offer).toEqual(offer);
    await acceptSeatCancelOffer("me", offer);
    expect(billing().cancelOffer).toEqual({ price: "$24.50", renewsAt });
    setBilling({ seatMembershipId: "replacement" });
    const replaced = await getExtraSeatBilling("me");
    expect(replaced?.discount).toBeUndefined();
    expect(replaced?.offer).toBeNull();
  });

  test("another buyer, a non-seat purchase, an existing discount, or changed terms cannot be accepted", async () => {
    const original = renewal;
    for (const change of [
      { metadata: { kind: "linkedin_seats", workspaceId: "other" } },
      { metadata: { kind: "pro", workspaceId: "me" } },
      { promo_code_id: "already_discounted" },
      { cancel_at_period_end: true },
      { scheduled_variant_id: "plan_changed" },
      { current_period_end: "2099-02-01T00:00:00Z" },
      { renewal_price: { amount: "80.00", currency: "usd" } },
      { renewal_price: { amount: "0", currency: "usd" } },
    ]) {
      renewal = { ...original, ...change };
      await expect(acceptSeatCancelOffer("me", offer)).rejects.toThrow("no longer available");
    }
    expect(writes).toEqual([]);
  });

  test("the wrong percentage or duration is never applied and a failed offer still leaves cancellation available", async () => {
    const original = promoResponse;
    for (const change of [{ amount_off: 0.25 }, { duration: "forever" }, { product: { id: "prod_pro" } }]) {
      promoResponse = { ...original, ...change };
      await expect(acceptSeatCancelOffer("me", offer)).rejects.toThrow("did not confirm");
    }
    expect(writes.every(({ path }) => path === "/api/v1/promo_codes")).toBe(true);
    promoResponse = original;
    applyResponse = () => Response.json({ promo_code_id: "wrong" });
    await expect(acceptSeatCancelOffer("me", offer)).rejects.toThrow("did not apply");
    expect(billing().seatCancelOffer).toBeUndefined();
    await cancelOwnExtraSeats("me");
    expect(writes.at(-1)).toEqual({
      method: "PATCH", path: "/api/v1/memberships/seats", body: { cancel_at_period_end: true },
    });
  });
});

// After a reload only Whop knows the plan was cancelled. Without this, Settings
// says "Renews on" and offers Cancel plan again to someone who already left.
describe("subscription billing in Settings", () => {
  const ending = { id: "mine", planId: solo, email: "me@example.com", cancelAtPeriodEnd: true };

  test("each membership supplies its own next charge and period, even with a free renewal", async () => {
    memberships = [{
      ...ending, cancelAtPeriodEnd: false,
      details: { ...renewal, renewal_price: { amount: "29.00", currency: "usd" } },
    }];
    setBilling({ seatMembershipId: "seats" });
    renewal = { ...renewal, current_period_end: "2027-02-09T00:00:00Z", renewal_price: { amount: "0", currency: "usd" } };
    expect(await getPlanBilling("me")).toMatchObject({
      renewalPrice: "$29", currentPeriodEnd: "2027-01-20T00:00:00Z",
    });
    expect(await getExtraSeatBilling("me")).toMatchObject({
      renewalPrice: "$0", currentPeriodEnd: "2027-02-09T00:00:00Z",
    });
    expect(writes).toEqual([]);
  });

  test("if the detailed lookup fails, Settings keeps the verified link and either date format without guessing a price", async () => {
    const date = "2027-02-09T00:00:00.000Z";
    const manageUrl = "https://whop.com/billing/manage/mber_pro";
    for (const renewalPeriodEnd of [date, String(Date.parse(date) / 1000)]) {
      memberships = [{ ...ending, cancelAtPeriodEnd: false, manageUrl, renewalPeriodEnd, details: null }];
      const billing = await getPlanBilling("me");
      expect(billing).toMatchObject({ manageUrl, currentPeriodEnd: date, cancellation: null });
      expect(billing?.renewalPrice).toBeUndefined();
    }
    expect(writes).toEqual([]);
  });

  test("an unknown amount, a changed plan or paused billing must not promise the current price", async () => {
    memberships = [{ ...ending, cancelAtPeriodEnd: false }];
    renewal.renewal_price = { amount: "", currency: "usd" };
    expect((await getPlanBilling("me"))?.renewalPrice).toBeUndefined();
    renewal.renewal_price = { amount: "29.50", currency: "usd" };
    renewal.scheduled_variant_id = "other";
    expect((await getPlanBilling("me"))?.renewalPrice).toBeUndefined();
    renewal = { ...renewal, scheduled_variant_id: null, most_recent_action: "paused_at" };
    expect(await getPlanBilling("me")).toMatchObject({ currentPeriodEnd: null, cancellation: null });
    renewal = { ...renewal, most_recent_action: "canceling_on", cancel_at_period_end: true };
    expect(await getPlanBilling("me")).toMatchObject({ cancellation: { endsAt: renewal.current_period_end } });
  });

  test("only a scheduled renewal can supply a missing date, and an expiry is not a charge", async () => {
    setBilling({ seatMembershipId: "seats" });
    const date = "2027-02-09T00:00:00Z";
    renewal = { ...renewal, current_period_end: null, most_recent_action: "renewing_on", most_recent_action_at: date };
    expect((await getExtraSeatBilling("me"))?.currentPeriodEnd).toBe(date);
    renewal = { ...renewal, current_period_end: date, renewal_price: null };
    expect((await getExtraSeatBilling("me"))?.currentPeriodEnd).toBeNull();
  });

  test("Manage uses each purchase's own Whop link without modifying either membership", async () => {
    const planLink = "https://whop.com/billing/manage/mber_pro";
    const seatLink = "https://whop.com/billing/manage/mber_seats";
    memberships = [{ ...ending, cancelAtPeriodEnd: false, manageUrl: planLink }];
    setBilling({ seatMembershipId: "seats" });
    renewal = { ...renewal, manage_url: seatLink, metadata: { email: "seats@example.com" } };

    expect(await getPlanBilling("me")).toMatchObject({ manageUrl: planLink, payerEmail: "me@example.com" });
    expect(await getExtraSeatBilling("me")).toMatchObject({ manageUrl: seatLink, payerEmail: "seats@example.com" });
    expect(writes).toEqual([]);
  });

  test("a stored payer email cannot expose someone else's billing link", async () => {
    setBilling({ payerEmail: "victim@example.com" });
    memberships = [{ ...ending, email: "victim@example.com", cancelAtPeriodEnd: false, manageUrl: "https://whop.com/billing/manage/mber_other" }];
    expect(await getPlanBilling("me")).toBeNull();
  });

  test("a non-Whop destination is never used for billing", async () => {
    setBilling({ seatMembershipId: "seats" });
    renewal = { ...renewal, manage_url: "https://whop.com.example.org/billing/manage/mber_seats" };
    expect((await getExtraSeatBilling("me"))?.manageUrl).toBeUndefined();
  });

  test("reports when a cancelled plan ends", async () => {
    memberships = [ending];
    expect((await getPlanBilling("me"))?.cancellation).toEqual({ endsAt: "2027-01-20T00:00:00Z" });
    expect(writes).toEqual([]);
  });

  test("a plan that renews, or was resumed on whop.com, is not cancelled", async () => {
    memberships = [{ ...ending, cancelAtPeriodEnd: false }];
    expect((await getPlanBilling("me"))?.cancellation).toBeNull();
  });

  test("one of two plans still renewing keeps the Cancel button, or it keeps charging", async () => {
    memberships = [ending, { ...ending, id: "second", cancelAtPeriodEnd: false }];
    expect((await getPlanBilling("me"))?.cancellation).toBeNull();
  });

  test("somebody else's cancelled plan does not hide this login's Cancel button", async () => {
    setBilling({ payerEmail: "victim@example.com" });
    memberships = [{ ...ending, email: "victim@example.com" }];
    expect(await getPlanBilling("me")).toBeNull();
  });
});

// The in-app Cancel buttons must work independently of the billing links.
describe("everything that charges can be stopped from Settings", () => {
  test("a plan whose last payment failed can be cancelled, but gets no discount", async () => {
    memberships = [{ id: "mine", planId: solo, email: "me@example.com", status: "past_due" }];
    renewal = { ...renewal, status: "past_due" };

    expect(await getCancelOffer("me")).toBeNull();
    await cancelOwnPlan("me");
    expect(writes.map((write) => write.path)).toEqual(["/api/v1/memberships/mine"]);
  });

  test("cancelling extra seats ends only the seats, after the paid period", async () => {
    memberships = [{ id: "pro", planId: solo, email: "me@example.com" }];
    setBilling({ seatMembershipId: "seats" });

    expect(await cancelOwnExtraSeats("me")).toEqual({ endsAt: "2027-01-20T00:00:00Z" });
    expect(writes).toEqual([
      { method: "PATCH", path: "/api/v1/memberships/seats", body: { cancel_at_period_end: true } },
    ]);
  });

  test("seats are not reported cancelled when there are none or Whop still renews them", async () => {
    await expect(cancelOwnExtraSeats("me")).rejects.toThrow("No extra seats");
    expect(writes).toEqual([]);

    setBilling({ seatMembershipId: "seats" });
    patchResponse = (id) => Response.json({ id, status: "active", cancel_at_period_end: false });
    await expect(cancelOwnExtraSeats("me")).rejects.toThrow("did not schedule");
  });

  test("cancelled seats still show as cancelled after a reload", async () => {
    setBilling({ seatMembershipId: "seats" });
    expect((await getExtraSeatBilling("me"))?.cancellation).toBeNull();
    renewal = { ...renewal, cancel_at_period_end: true };
    expect((await getExtraSeatBilling("me"))?.cancellation).toEqual({ endsAt: "2027-01-20T00:00:00Z" });
  });

  test("an AppSumo buyer is told about an old monthly plan only while it renews, and is not sold it again", async () => {
    setBilling({ provider: "appsumo" });
    expect(await hasRenewingMonthlyPlan("me")).toBe(false);

    memberships = [{ id: "old", planId: solo, email: "me@example.com" }];
    expect(await hasRenewingMonthlyPlan("me")).toBe(true);
    expect(await getCancelOffer("me")).toBeNull();

    memberships = [{ ...memberships[0], cancelAtPeriodEnd: true }];
    expect(await hasRenewingMonthlyPlan("me")).toBe(false);
  });

  // Settings asks this of every AppSumo buyer now. One who never had a plan
  // must not read that it still renews because Whop is down.
  test("Whop being down says nothing about a buyer with no sign of an old plan", async () => {
    setBilling({ provider: "appsumo" });
    whopDown = true;
    expect(await hasRenewingMonthlyPlan("me", false)).toBe(false);
    expect(await hasRenewingMonthlyPlan("me")).toBe(true);
  });
});

describe("taking a cancellation back", () => {
  const ending = (id: string, endsAt: string): FakeMembership => ({
    id, planId: solo, email: "me@example.com", cancelAtPeriodEnd: true,
    details: { status: "active", cancel_at_period_end: true, current_period_end: endsAt },
  });
  const resumed = () => writes.map(({ path }) => path.match(/memberships\/(\w+)\/uncancel$/)?.[1]);

  test("only the plan that lasts longest comes back, or two would charge", async () => {
    memberships = [ending("first", "2027-01-05T00:00:00Z"), ending("second", "2027-01-20T00:00:00Z")];
    await resumeOwnPlan("me");
    expect(resumed()).toEqual(["second"]);
  });

  test("nothing is restarted beside a plan that still renews, or on someone else's plan", async () => {
    memberships = [ending("old", "2027-01-05T00:00:00Z"), { id: "current", planId: solo, email: "me@example.com" }];
    await resumeOwnPlan("me");
    memberships = [{ ...ending("theirs", "2027-01-05T00:00:00Z"), metadata: { workspaceId: "someone-else" } }];
    await expect(resumeOwnPlan("me")).rejects.toThrow("This plan has ended");
    expect(writes).toEqual([]);
  });

  test("the plan is not reported kept while Whop is still going to end it", async () => {
    memberships = [ending("mine", "2027-01-05T00:00:00Z")];
    uncancelWorks = false;
    await expect(resumeOwnPlan("me")).rejects.toThrow("did not take back");
  });

  test("extra seats come back on their own membership", async () => {
    setBilling({ seatMembershipId: "seats" });
    memberships = [ending("plan", "2027-01-05T00:00:00Z"), { ...ending("seats", "2027-01-05T00:00:00Z") }];
    await resumeOwnExtraSeats("me");
    expect(resumed()).toEqual(["seats"]);
  });
});

test("a completed cancellation is not a successful resumption even with the pending flag cleared", async () => {
  // The list still shows a pending cancellation, but the detail now says it ended.
  memberships = [{
    id: "ended", email: "me@example.com", planId: solo, cancelAtPeriodEnd: true,
    details: { status: "canceled", cancel_at_period_end: false, current_period_end: "2025-01-20T00:00:00Z" },
  }];
  await expect(resumeOwnPlan("me")).rejects.toThrow();
});

test("expired seats cannot be reported as renewing when Whop clears the cancellation flag", async () => {
  setBilling({ seatMembershipId: "seats" });
  renewal = { status: "expired", cancel_at_period_end: false };
  await expect(resumeOwnExtraSeats("me")).rejects.toThrow("No active extra seats");
  expect(writes).toEqual([]);
});
