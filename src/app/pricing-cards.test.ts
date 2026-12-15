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
});
