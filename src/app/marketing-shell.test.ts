import { afterEach, expect, mock, setSystemTime, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PRO_OFFER_ENDS_AT, proOfferEndsHere } from "@/lib/whop-plan-selection";

let user: { id: string } | null | undefined = null;
mock.module("@clerk/nextjs", () => ({
  useUser: () => ({ user, isLoaded: user !== undefined, isSignedIn: !!user }),
}));
const { usePricingPlan: useRealPricingPlan } = await import("./use-pricing-plan");
let viewer: ReturnType<typeof useRealPricingPlan> | undefined;
mock.module("./use-pricing-plan", () => ({
  usePricingPlan() {
    const plan = useRealPricingPlan();
    return viewer ?? plan;
  },
}));
const { MarketingHeader } = await import("./marketing-shell");

afterEach(() => {
  setSystemTime();
  viewer = undefined;
  user = null;
});

test("the offer links to Pro above the navigation so visitors can still use the menu and see terms before checkout", () => {
  setSystemTime(new Date("2027-01-01T00:00:00Z"));
  const html = renderToStaticMarkup(createElement(MarketingHeader));
  const [banner, navigation] = html.split("<header");
  expect(banner).toContain('href="/pricing#pro"');
  expect(banner).toContain("Get started");
  expect(banner).not.toContain("Get Pro");
  expect(banner).toContain("New Year Offer: Get 1 Month of Omentir for Free");
  expect(banner).not.toContain("/checkout");
  // A visitor must be able to dismiss the bar: it stays on screen while they scroll.
  expect(banner).toContain('<button type="button" aria-label="Close"');
  expect(navigation).not.toContain("New Year Offer: Get 1 Month of Omentir for Free");
  expect(navigation).toContain('href="/pricing"');
});

test("the header never advertises a price unavailable to past customers, subscribers or visitors after expiry", () => {
  setSystemTime(new Date("2027-01-01T00:00:00Z"));
  for (viewer of [{ regular: true }, { regular: false, plan: "solo" }] as const) {
    expect(renderToStaticMarkup(createElement(MarketingHeader))).not.toContain("New Year Offer: Get 1 Month of Omentir for Free");
  }
  viewer = { regular: false };
  setSystemTime(new Date(PRO_OFFER_ENDS_AT));
  expect(renderToStaticMarkup(createElement(MarketingHeader))).not.toContain("New Year Offer: Get 1 Month of Omentir for Free");
});

test("the first paint reserves the same space as a pending plan check, without hiding the offer for guests", () => {
  setSystemTime(new Date("2027-01-01T00:00:00Z"));
  user = undefined;
  const html = renderToStaticMarkup(createElement(MarketingHeader));
  const script = html.match(/data-pending="auth"><script[^>]*>([\s\S]*?)<\/script>/)?.[1];
  if (!script) throw new Error("Missing pre-paint banner check");

  const firstPaint = (cookie: string, closed = false) => {
    const banner = { className: "cal-offer-banner", dataset: { pending: "auth" } };
    runInNewContext(script, {
      Date,
      document: { cookie, currentScript: { parentElement: banner } },
      localStorage: { getItem: (key: string) => closed && key === "omentir:offer-banner-closed" ? "1" : null },
    });
    return banner;
  };

  expect(firstPaint("__client_uat=0")).toEqual({ className: "cal-offer-banner", dataset: { pending: "auth" } });
  expect(firstPaint("__session=example", true).className).toBe("hidden");
  for (const cookie of ["__session=example", "a=b; __session_dev=example", "__client_uat=123"]) {
    expect(firstPaint(cookie).dataset.pending).toBe("plan");
  }

  user = { id: "checking-plan" };
  const pending = renderToStaticMarkup(createElement(MarketingHeader));
  expect(pending).toContain('class="cal-offer-banner" data-pending="plan"');
  expect(pending).not.toContain('href="/pricing#pro"');

  // A cached page can outlive the visitor's local deadline.
  setSystemTime(proOfferEndsHere());
  expect(firstPaint("").className).toBe("hidden");
});
