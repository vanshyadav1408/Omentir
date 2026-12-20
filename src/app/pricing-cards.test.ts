import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import PricingCards from "./pricing-cards";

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
