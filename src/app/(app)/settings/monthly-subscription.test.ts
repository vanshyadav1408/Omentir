import { expect, test } from "bun:test";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { billingRenewsOnWhop, planRenewsOnWhop } from "@/lib/account-deletion";
import LinkedInSeatsCard from "./linkedin-seats-card";
import MonthlySubscription from "./monthly-subscription";

type Props = ComponentProps<typeof MonthlySubscription>;
const billing = {
  plan: "solo",
  provider: "whop",
  status: "active",
  payerEmail: "billing@example.com",
  currentPeriodEnd: "2027-01-03T02:00:00Z",
  updatedAt: "2026-12-03T02:00:00Z",
} as const;

function render(overrides: Partial<Props> = {}) {
  return renderToStaticMarkup(createElement(MonthlySubscription, {
    billing,
    membership: null,
    email: "login@example.com",
    timeZone: "America/Los_Angeles",
    justCancelled: null,
    onCancel() {},
    ...overrides,
  }));
}

test("Pro keeps billing actions below the summary and uses the same local date for renewal and access", () => {
  const manageUrl = "https://whop.com/billing/manage/mber_pro";
  const html = render({ membership: { manageUrl, cancellation: null } });
  const [summary, actions] = html.split(">Billing<");
  expect(summary).toContain("$49/month");
  expect(summary).toContain("Renews on Jan 2, 2027");
  expect(summary).not.toMatch(/Active|Upgrade|<button|<a /);
  expect(actions).toContain("billing@example.com");
  expect(actions).toContain(`href="${manageUrl}"`);
  expect(actions).toContain("You keep access until Jan 2, 2027.");
  expect(actions).toMatch(/<button type="button"[^>]*>Cancel plan<\/button>/);
});

test("missing Whop details never invent a date or prevent the buyer from cancelling", () => {
  const html = render({ billing: { ...billing, currentPeriodEnd: undefined } });
  expect(html).not.toContain("Renews on");
  expect(html).toContain("You keep access until the end of your billing period.");
  expect(html).toContain("https://whop.com/@me/settings/orders/");
  expect(html).toContain("Cancel plan");
});

test("the retention discount describes just the next payment, and cancellation replaces it", () => {
  const discount = { price: "$24.50", renewsAt: billing.currentPeriodEnd };
  expect(render({ discount })).toContain("Renews on Jan 2, 2027 for $24.50");
  const html = render({ discount, justCancelled: { endsAt: billing.currentPeriodEnd } });
  expect(html).toContain("Cancelled. You keep access until Jan 2, 2027.");
  expect(html).not.toMatch(/Cancel plan|24\.50|Renews on/);
});

test("extra seats use their own charge and cancellation even on a lifetime account", () => {
  const seats = {
    ...billing, plan: "lifetime", seatMembershipId: "mem_seats", extraLinkedInSeats: 2, extraSeatMonthlyUsd: 65,
  } as const;
  expect(planRenewsOnWhop(seats)).toBe(false);
  expect(billingRenewsOnWhop(seats)).toBe(true);
  const html = render({
    billing: seats,
    extraSeats: 2,
    membership: { payerEmail: "seats@example.com", cancellation: null },
  });
  expect(html).toContain("$65/month");
  expect(html).toContain("2 extra LinkedIn accounts");
  expect(html).toContain("seats@example.com");
  expect(html).not.toContain("billing@example.com");
  expect(html).toContain("Cancel seats");
  expect(html).not.toMatch(/Cancel plan|Jan 2/);
  expect(render({ billing, extraSeats: 1 })).not.toContain("Cancel seats");
  const ended = render({ billing: seats, extraSeats: 2, membership: { cancellation: { endsAt: null } } });
  expect(ended).toContain("the end of your billing period");
  expect(ended).not.toMatch(/Cancel seats|Jan 2/);
});

test("a one-time seat discount never becomes the regular monthly price", () => {
  const html = render({
    billing: { ...billing, seatMembershipId: "seats", extraSeatMonthlyUsd: 40 },
    extraSeats: 2,
    membership: { cancellation: null, monthlyUsd: 80 },
    discount: { price: "$40", renewsAt: "2027-01-12T02:00:00Z" },
  });
  expect(html).toContain("$80/month");
  expect(html).toContain("Renews on Jan 11, 2027 for $40");
  expect(html).not.toContain("$40/month");
  expect(html).toContain("Cancel seats");
});

test("seat checkout uses the regular price and never invites a duplicate purchase", () => {
  const props = { includedAccounts: 1, currentSeats: 0, subscribed: true };
  const html = renderToStaticMarkup(createElement(LinkedInSeatsCard, props));
  expect(html).toContain("New subscription");
  expect(html).toContain("2 accounts in total");
  expect(html).toContain("$40/month");
  expect(html).toContain('href="/checkout/seats?count=1"');
  expect(html).not.toMatch(/50%|Cancel seats/);
  const existing = renderToStaticMarkup(createElement(LinkedInSeatsCard, { ...props, currentSeats: 2, monthlyUsd: 65 }));
  expect(existing).toContain("$65/month");
  expect(existing).not.toMatch(/checkout\/seats|\$80/);
  const inactive = renderToStaticMarkup(createElement(LinkedInSeatsCard, { ...props, subscribed: false }));
  expect(inactive).not.toContain("checkout/seats");
});
