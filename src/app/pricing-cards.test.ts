import { describe, expect, mock, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { pricingPlans } from "./pricing-plans";

// Marks what next/link renders, so a test can tell it from a plain link.
mock.module("next/link", () => ({
  default: (props: Record<string, unknown>) => createElement("a", { ...props, "data-next-link": "" }),
}));
const { default: PricingCards } = await import("./pricing-cards");

const GUARANTEE = "Get 3 bookings weekly or receive a full refund.";

describe("upgrade page plan cards", () => {
  test("a lifetime holder is not promised the monthly plan's refund guarantee, because a lifetime purchase is refunded on its own terms", () => {
    const html = renderToStaticMarkup(createElement(PricingCards, { currentPlan: "lifetime" }));
    expect(html).not.toContain(GUARANTEE);
    expect(html).toContain("Your lifetime plan includes everything in Pro.");
    // Still marked as covered, so the card never sells them a monthly plan.
    expect(html).toContain("Your current plan");
  });

  test("every place that sells Pro tells the buyer it auto-renews and where to cancel, before they subscribe", () => {
    for (const site of [true, false]) {
      const html = renderToStaticMarkup(createElement(PricingCards, { site }));
      expect(html).toContain("Pro renews every month until you cancel.");
      expect(html).toContain("Settings, under Subscription");
    }
  });

  // next/link fetches its page before a click. A fetch of /checkout creates a
  // Whop checkout and logs checkout_started, so looking at the price would
  // count as starting to pay and the drop-off could not be measured.
  test("Subscribe is a plain link, so seeing the price never starts a checkout", () => {
    for (const site of [true, false]) {
      const links = renderToStaticMarkup(createElement(PricingCards, { site })).match(/<a [^>]*>/g) ?? [];
      const checkout = links.filter((link) => link.includes('href="/checkout'));
      const demo = links.filter((link) => link.includes('href="/demo"'));
      expect(checkout).toHaveLength(1);
      expect(checkout[0]).not.toContain("data-next-link");
      // Proves the marker works: an ordinary page still goes through next/link.
      expect(demo[0]).toContain("data-next-link");
    }
  });

  test("a monthly subscriber and a visitor still see the guarantee that the Pro plan is sold on", () => {
    expect(renderToStaticMarkup(createElement(PricingCards, { currentPlan: "solo" }))).toContain(GUARANTEE);
    expect(renderToStaticMarkup(createElement(PricingCards, {}))).toContain(GUARANTEE);
  });

  // New customers are charged $49 for 2 months at checkout, then $49 a month.
  // The card is where they read that before they pay.
  test("a visitor sees what a new customer is charged, and what the plan costs after the first 2 months", () => {
    for (const site of [true, false]) {
      const html = renderToStaticMarkup(createElement(PricingCards, { site }));
      expect(html).toContain("for 2 months, then $49/month");
      expect(html).toContain("New customers pay $49 for the first 2 months, then $49 a month.");
    }
  });

  // The "1 month free" headline, its end date and the struck-through price
  // call the price an offer. A past customer or a subscriber is charged the
  // regular price, so on their card these would promise a deal that checkout
  // does not give them.
  test("the offer headline, its end date and the struck-through price sit with the new-customer price and never with the regular price", () => {
    for (const site of [true, false]) {
      const offer = renderToStaticMarkup(createElement(PricingCards, { site }));
      expect(offer).toContain("1 month free");
      // Before the page is live in a browser the end is stated in words; the
      // countdown replaces them there.
      expect(offer).toContain("Ends 24 December");
      expect(offer).toMatch(/<s[^>]*>\$98<\/s>/);
      for (const props of [{ regular: true }, { currentPlan: "solo" as const }, { currentPlan: "lifetime" as const }]) {
        const html = renderToStaticMarkup(createElement(PricingCards, { site, ...props }));
        expect(html).not.toContain("1 month free");
        expect(html).not.toContain("Ends 24 December");
        expect(html).not.toContain("$98");
      }
    }
  });

  // The struck-through price tells the buyer what those months cost without
  // the offer. If the monthly price or the length of the offer changes and
  // this figure is left behind, the card shows a saving that is not real.
  test("the struck-through price is what the offer's months cost at the regular monthly price", () => {
    for (const plan of pricingPlans) {
      if (!plan.intro?.was) continue;
      const monthly = Number(plan.price.match(/^\$(\d+)\/month$/)?.[1]);
      const months = Number(plan.intro.term.match(/^for (\d+) months/)?.[1]);
      expect(plan.intro.was).toBe("$" + monthly * months);
    }
  });

  test("a past customer and a subscriber see the regular monthly price, because that is what they are charged", () => {
    for (const site of [true, false]) {
      for (const props of [{ regular: true }, { currentPlan: "solo" as const }]) {
        const html = renderToStaticMarkup(createElement(PricingCards, { site, ...props }));
        expect(html).not.toContain("for 2 months");
        expect(html).not.toContain("New customers pay");
        expect(html).toContain("/month");
      }
    }
  });
});
