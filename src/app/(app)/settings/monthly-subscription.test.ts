import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { pricingPlans } from "@/app/pricing-plans";
import { billingRenewsOnWhop, planRenewsOnWhop } from "@/lib/account-deletion";
import { PRO_OFFER_ENDS_AT } from "@/lib/whop-plan-selection";
import LinkedInSeatsCard from "./linkedin-seats-card";
import MonthlySubscriptions from "./monthly-subscription";

type Props = ComponentProps<typeof MonthlySubscriptions>;
const billing = {
  plan: "solo",
  provider: "whop",
  status: "active",
  payerEmail: "billing@example.com",
  currentPeriodEnd: "2027-01-03T02:00:00Z",
  updatedAt: "2026-12-03T02:00:00Z",
} as const;

const plan = { membership: null, onCancel() {}, onResume() {} };
const seats = { ...plan, count: 2 };

beforeAll(() => setSystemTime(new Date("2026-12-28T00:00:00Z")));
afterAll(() => setSystemTime());

function render(overrides: Partial<Props> = {}) {
  return renderToStaticMarkup(createElement(MonthlySubscriptions, {
    billing,
    email: "login@example.com",
    timeZone: "America/Los_Angeles",
    plan,
    ...overrides,
  }));
}

test("Pro keeps billing actions below the summary and uses the same local date for renewal and access", () => {
  const manageUrl = "https://whop.com/billing/manage/mber_pro";
  const html = render({ plan: { ...plan, membership: { manageUrl, cancellation: null, renewalPrice: "$49" } } });
  const [summary, actions] = html.split(">Billing<");
  expect(summary).toContain("$49/month");
  expect(summary).toContain("(Renews for $49 on 2nd Jan)");
  expect(summary).not.toMatch(/Active|Upgrade|<button|<a /);
  expect(actions).toContain("billing@example.com");
  expect(actions).toContain(`href="${manageUrl}"`);
  expect(actions).toContain("You keep access until Jan 2, 2027.");
  expect(actions).toMatch(/<button type="button"[^>]*>Cancel plan<\/button>/);
});

test("the monthly plan and seats show their own charge and local renewal beside each name, including zero", () => {
  const html = render({
    billing: { ...billing, plan: "startup", seatMembershipId: "seats", extraSeatMonthlyUsd: 80 },
    plan: { ...plan, membership: { cancellation: null, renewalPrice: "$29", currentPeriodEnd: "2027-02-10T01:00:00Z" } },
    seats: { ...seats, membership: { cancellation: null, renewalPrice: "$0", currentPeriodEnd: "2027-02-23T17:00:00Z" } },
  });
  expect(html).toMatch(/Monthly plan<span[^>]*>\(Renews for \$29 on 9th Feb\)<\/span><\/h3>/);
  expect(html).toMatch(/Extra Seats<span[^>]*>\(Renews for \$0 on 23rd Feb\)<\/span><\/h3>/);
  expect(html).toContain("$29/month");
  expect(html).toContain("$0/month");
  expect(html).not.toMatch(/\$49|\$80|Jan 2/);
});

test("a missing amount leaves the date alone, and a past or explicitly absent renewal never uses a cached date", () => {
  expect(render({ billing: { ...billing, plan: "startup" } })).toContain("(Renews on 2nd Jan)");
  for (const currentPeriodEnd of [null, "2026-12-01T00:00:00Z", "unknown"]) {
    const html = render({ plan: { ...plan, membership: { cancellation: null, currentPeriodEnd } } });
    expect(html).not.toContain("Renews");
    expect(html).toContain("Cancel plan");
  }
});

test("missing Whop details never invent a date or prevent the buyer from cancelling", () => {
  const html = render({ billing: { ...billing, currentPeriodEnd: undefined } });
  expect(html).not.toContain("Renews");
  expect(html).toContain("You keep access until the end of your billing period.");
  expect(html).toContain("https://whop.com/@me/settings/orders/");
  expect(html).toContain("Cancel plan");
});

test("the retention discount describes just the next payment, and cancellation replaces it", () => {
  const discount = { price: "$24.50", renewsAt: billing.currentPeriodEnd };
  const active = render({ plan: { ...plan, discount, membership: { cancellation: null, renewalPrice: "$24.50" } } });
  expect(active).toContain("(Renews for $24.50 on 2nd Jan)");
  expect(active).toContain("$49/month");
  expect(active).not.toContain("$24.50/month");
  const html = render({ plan: { ...plan, discount, justCancelled: { endsAt: billing.currentPeriodEnd } } });
  expect(html).toContain("Cancelled. You keep access until Jan 2, 2027.");
  expect(html).not.toMatch(/Cancel plan|24\.50|Renews/);
});

test("a discounted monthly plan keeps its own regular rate after a reload", () => {
  const html = render({
    billing: { ...billing, plan: "startup" },
    plan: {
      ...plan,
      membership: { cancellation: null, renewalPrice: "$14.50" },
      discount: { price: "$14.50", fullPrice: "$29", renewsAt: billing.currentPeriodEnd },
    },
  });
  expect(html).toContain("$29/month");
  expect(html).toContain("(Renews for $14.50 on 2nd Jan)");
  expect(html).not.toContain("$14.50/month");
});

test("extra seats use their own charge and cancellation even on a lifetime account", () => {
  const lifetime = {
    ...billing, plan: "lifetime", seatMembershipId: "mem_seats", extraLinkedInSeats: 2, extraSeatMonthlyUsd: 65,
  } as const;
  expect(planRenewsOnWhop(lifetime)).toBe(false);
  expect(billingRenewsOnWhop(lifetime)).toBe(true);
  const html = render({
    billing: lifetime,
    plan: undefined,
    seats: { ...seats, membership: { payerEmail: "seats@example.com", cancellation: null } },
  });
  expect(html).toContain("$65/month");
  expect(html).toContain("2 extra LinkedIn accounts");
  expect(html).toContain("seats@example.com");
  expect(html).not.toContain("billing@example.com");
  expect(html).toContain("Cancel seats");
  expect(html).not.toMatch(/Cancel plan|Jan 2|Renews/);
  expect(render({ billing, seats: { ...seats, count: 1 } })).not.toContain("Cancel seats");
  const ended = render({
    billing: lifetime, plan: undefined,
    seats: { ...seats, membership: { cancellation: { endsAt: null } } },
  });
  expect(ended).toContain("the end of your billing period");
  expect(ended).not.toMatch(/Cancel seats|Jan 2/);
});

test("a one-time seat discount never becomes the regular monthly price", () => {
  const html = render({
    billing: { ...billing, seatMembershipId: "seats", extraSeatMonthlyUsd: 40 },
    seats: {
      ...seats,
      membership: { cancellation: null, monthlyUsd: 80, renewalPrice: "$40" },
      discount: { price: "$40", renewsAt: "2027-01-12T02:00:00Z" },
    },
  });
  expect(html).toContain("$80/month");
  expect(html).toContain("(Renews for $40 on 11th Jan)");
  expect(html).not.toContain("$40/month");
  expect(html).toContain("Cancel seats");
});

test("two purchases share one summary and one billing row without losing either cancellation", () => {
  const html = render({
    billing: { ...billing, plan: "startup", currentPeriodEnd: undefined, seatMembershipId: "seats", extraSeatMonthlyUsd: 0 },
    seats: { ...seats, count: 15, membership: { payerEmail: "BILLING@example.com", cancellation: null } },
  });
  expect(html.match(/Current subscription/g)).toHaveLength(1);
  expect(html.match(/>Billing</g)).toHaveLength(1);
  expect(html.match(/Update billing information/g)).toHaveLength(1);
  expect(html.match(/billing@example.com/gi)).toHaveLength(1);
  expect(html.match(/>Manage</g)).toHaveLength(1);
  expect(html).toContain("Monthly plan");
  expect(html).toContain("15 extra LinkedIn accounts");
  expect(html).toContain("$0/month");
  expect(html).toContain("Cancel plan");
  expect(html).toContain("Cancel seats");
  expect(html).not.toMatch(/\$49|Renews/);
});

test("different Whop destinations remain available and a cancelled purchase drops out of Manage", () => {
  const pro = { ...plan, membership: { manageUrl: "https://whop.com/billing/manage/pro", cancellation: null } };
  const extra = { ...seats, membership: {
    manageUrl: "https://whop.com/billing/manage/seats", payerEmail: "seats@example.com", cancellation: null,
  } };
  const both = { billing: { ...billing, seatMembershipId: "seats" }, plan: pro, seats: extra };
  const html = render(both);
  expect(html).toContain("Pro · billing@example.com");
  expect(html).toContain("Extra Seats · seats@example.com");
  expect(html).toContain(pro.membership.manageUrl);
  expect(html).toContain(extra.membership.manageUrl);
  expect(html.match(/>Manage</g)).toHaveLength(1);
  const remaining = render({ ...both, plan: { ...pro, justCancelled: { endsAt: null } } });
  expect(remaining).toContain(extra.membership.manageUrl);
  expect(remaining).toContain("Cancel seats");
  expect(remaining).not.toMatch(/billing@example.com|manage\/pro|Cancel plan|aria-expanded/);
});

// They could only come back by buying again once the paid period was over.
test("a cancelled purchase can be kept, and says from when it charges again", () => {
  const ended = { ...plan, membership: { cancellation: { endsAt: billing.currentPeriodEnd } } };
  const html = render({ plan: ended });
  expect(html).toContain("Cancelled. You keep access until Jan 2, 2027.");
  expect(html).toContain("Monthly payments continue from Jan 2, 2027.");
  expect(html).toMatch(/<button type="button"[^>]*>Keep plan<\/button>/);
  expect(html).not.toContain("Cancel plan");
  const kept = render({ plan: { ...ended, justCancelled: null } });
  expect(kept).toContain("Cancel plan");
  expect(kept).not.toMatch(/Cancelled|Keep plan/);
  // Nothing is left to keep once access has ended.
  expect(render({ billing: { ...billing, status: "cancelled" }, plan: ended })).not.toContain("Keep plan");
  const seatsEnded = render({
    billing: { ...billing, seatMembershipId: "seats" },
    seats: { ...seats, justCancelled: { endsAt: null } },
  });
  expect(seatsEnded).toContain("Keep seats");
  expect(seatsEnded).toContain("Cancel plan");
});

test("seat checkout uses the regular price and never invites a duplicate purchase", () => {
  const props = { includedAccounts: 1, currentSeats: 0 };
  const html = renderToStaticMarkup(createElement(LinkedInSeatsCard, props));
  expect(html).toContain("Extra Seats");
  expect(html).toContain("2 accounts in total");
  expect(html).toContain("$40/month");
  expect(html).toContain('href="/checkout/seats?count=1"');
  expect(html).not.toMatch(/50%|Cancel seats/);
  const existing = renderToStaticMarkup(createElement(LinkedInSeatsCard, { ...props, currentSeats: 2, monthlyUsd: 65 }));
  expect(existing).toContain("$65/month");
  expect(existing).not.toMatch(/checkout\/seats|\$80/);
});

test("without a subscription, Pro is the only offer and its benefits match the plan being sold", () => {
  const pro = pricingPlans.find((plan) => plan.name === "Pro")!;
  for (const status of [undefined, "cancelled", "expired", "suspended"] as const) {
    const html = render({ billing: status ? { ...billing, status } : undefined });
    expect(html).toContain("No active subscription");
    expect(html).not.toMatch(/Current subscription|Inactive|Enterprise|\/checkout/);
    expect(html.match(/>Pro</g)).toHaveLength(1);
    expect(html).toContain(pro.intro!.price);
    expect(html).toContain(`Then ${pro.price}`);
    expect(html).toContain("Offer ends");
    expect(html).toContain('href="/minimum-booking-guarantee"');
    expect(html).toContain(pro.includes);
    for (const benefit of pro.features) expect(html).toContain(benefit);
    expect(html.match(/href="\/upgrade"/g)).toHaveLength(1);
    expect(html).toMatch(/<a [^>]*href="\/upgrade"[^>]*>Subscribe</);
  }
});

test("after the introductory offer ends, Settings only shows the regular Pro price", () => {
  const now = new Date();
  setSystemTime(new Date(PRO_OFFER_ENDS_AT));
  try {
    const html = render({ billing: undefined });
    expect(html.replace(/<[^>]*>/g, "")).toContain("$49/month");
    expect(html).not.toMatch(/2 months|Then |Offer ends/);
  } finally {
    setSystemTime(now);
  }
});

test("an existing purchase keeps its billing controls and a pending buyer is not asked to subscribe again", () => {
  // Seats that still bill share the list, so there the ended plan keeps its name.
  const withSeats = render({ billing: { ...billing, status: "expired", seatMembershipId: "seats" }, seats });
  expect(withSeats).toContain("Inactive");
  expect(withSeats).toContain("Cancel seats");
  expect(withSeats).not.toContain("No active subscription");
  for (const status of ["active", "bypassed", "pending", "approval_pending"] as const) {
    expect(render({ billing: { ...billing, status } })).not.toContain("/upgrade");
  }
  // Cancelled, but the paid period still runs: "Keep plan" is the way back.
  const ending = render({ plan: { ...plan, membership: { cancellation: { endsAt: "2027-01-03T02:00:00Z" } } } });
  expect(ending).toContain("Keep plan");
  expect(ending).not.toContain("/upgrade");
});
