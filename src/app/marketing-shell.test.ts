import { afterEach, expect, mock, setSystemTime, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PRO_OFFER_ENDS_AT, proOfferEndsHere } from "@/lib/whop-plan-selection";

let user: { id: string } | null | undefined = null;
mock.module("@clerk/nextjs", () => ({
  useUser: () => ({ user, isLoaded: user !== undefined, isSignedIn: !!user }),
}));
const real = { ...(await import("./use-pricing-plan")) };
let viewer: ReturnType<typeof real.usePricingPlan> | undefined;
mock.module("./use-pricing-plan", () => ({
  ...real,
  usePricingPlan() {
    const plan = real.usePricingPlan();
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

// The gold used to appear a second after the page, once Clerk and the plan
// lookup had answered, and again on every page.
test("the offer is on the page from the first paint for everyone who can still get it, signed in or not", () => {
  setSystemTime(new Date("2027-01-01T00:00:00Z"));
  for (user of [undefined, null, { id: "plan-not-looked-up-yet" }]) {
    expect(renderToStaticMarkup(createElement(MarketingHeader))).toContain("New Year Offer: Get 1 Month of Omentir for Free");
  }
});

test("a cached page drops the offer before paint for a known customer, a closed bar or a passed deadline", () => {
  setSystemTime(new Date("2027-01-01T00:00:00Z"));
  const html = renderToStaticMarkup(createElement(MarketingHeader));
  const script = html.match(/class="cal-offer-banner"><script[^>]*>([\s\S]*?)<\/script>/)?.[1];
  if (!script) throw new Error("Missing pre-paint offer check");

  const firstPaint = (cookie: string, stored: Record<string, string> = {}) => {
    const banner = { className: "cal-offer-banner" };
    const page = { dataset: {} as Record<string, string> };
    runInNewContext(script, {
      Date,
      document: { cookie, currentScript: { parentElement: banner }, documentElement: page },
      localStorage: { getItem: (key: string) => stored[key] ?? null },
    });
    return { bar: banner.className !== "hidden", cards: !("regularPrice" in page.dataset) };
  };
  const customer = { [real.SAVED_VIEWER_KEY]: "user_1 solo" };

  for (const cookie of ["", "__client_uat=0", "__session=example", "a=b; __session_dev=example", "__client_uat=123"]) {
    expect(firstPaint(cookie)).toEqual({ bar: true, cards: true });
  }
  for (const cookie of ["__session=example", "a=b; __session_dev=example", "__client_uat=123"]) {
    expect(firstPaint(cookie, customer)).toEqual({ bar: false, cards: false });
  }
  // Signed out, a former customer cannot be told from a new visitor.
  expect(firstPaint("__client_uat=0", customer)).toEqual({ bar: true, cards: true });
  // Closing the bar says nothing about the price, so the cards stay.
  expect(firstPaint("__session=example", { "omentir:offer-banner-closed": "1" })).toEqual({ bar: false, cards: true });

  // A cached page can outlive the visitor's local deadline.
  setSystemTime(proOfferEndsHere());
  expect(firstPaint("").bar).toBe(false);
});
