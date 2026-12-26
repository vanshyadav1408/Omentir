import { afterEach, expect, mock, setSystemTime, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PRO_OFFER_ENDS_AT } from "@/lib/whop-plan-selection";
import type { usePricingPlan } from "./use-pricing-plan";

let viewer: ReturnType<typeof usePricingPlan> = { regular: false };
mock.module("./use-pricing-plan", () => ({ usePricingPlan: () => viewer }));
mock.module("@clerk/nextjs", () => ({ useUser: () => ({ isSignedIn: false }) }));
const { MarketingHeader } = await import("./marketing-shell");

afterEach(() => {
  setSystemTime();
  viewer = { regular: false };
});

test("the offer links to Pro above the navigation so visitors can still use the menu and see terms before checkout", () => {
  setSystemTime(new Date("2027-01-01T00:00:00Z"));
  const html = renderToStaticMarkup(createElement(MarketingHeader));
  const [banner, navigation] = html.split("<header");
  expect(banner).toContain('href="/pricing#pro"');
  expect(banner).toContain("Get Started");
  expect(banner).not.toContain("Get Pro");
  expect(banner).toContain("New Year offer");
  expect(banner).toContain("1 month free on Pro");
  expect(banner).toContain("2 months for $49");
  expect(banner).not.toContain("Ends 6 January");
  expect(banner).not.toContain("/checkout");
  expect(navigation).not.toContain("1 month free on Pro");
  expect(navigation).toContain('href="/pricing"');
});

test("the header never advertises a price unavailable to past customers, subscribers or visitors after expiry", () => {
  setSystemTime(new Date("2027-01-01T00:00:00Z"));
  for (viewer of [{ regular: true }, { regular: false, plan: "solo" }] as const) {
    expect(renderToStaticMarkup(createElement(MarketingHeader))).not.toContain("New Year offer");
  }
  viewer = { regular: false };
  setSystemTime(new Date(PRO_OFFER_ENDS_AT));
  expect(renderToStaticMarkup(createElement(MarketingHeader))).not.toContain("New Year offer");
});
