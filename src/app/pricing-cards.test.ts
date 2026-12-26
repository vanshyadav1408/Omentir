import { describe, expect, mock, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { pricingPlans } from "./pricing-plans";

// Marks what next/link renders, so a test can tell it from a plain link.
mock.module("next/link", () => ({
  default: (props: Record<string, unknown>) => createElement("a", { ...props, "data-next-link": "" }),
}));
const { default: PricingCards } = await import("./pricing-cards");
let viewer: { regular: boolean; plan?: "solo" | "lifetime" | "enterprise" } = { regular: false };
mock.module("./use-pricing-plan", () => ({ usePricingPlan: () => viewer }));
const { default: ProOfferHeader } = await import("./pro-offer-header");

const GUARANTEE = "3 bookings a week";

describe("upgrade page plan cards", () => {
  test("a lifetime holder is not promised the monthly plan's refund guarantee, because a lifetime purchase is refunded on its own terms", () => {
    for (const site of [true, false]) {
      const html = renderToStaticMarkup(createElement(PricingCards, { site, currentPlan: "lifetime" }));
      expect(html).not.toContain("/minimum-booking-guarantee");
      expect(html.replace(/<[^>]*>/g, "")).not.toContain(GUARANTEE);
      expect(html).toContain("Your lifetime plan includes everything in Pro.");
      expect(html).toContain("Your current plan");
      expect(html).not.toContain("/checkout");
    }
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

  test("visitors and monthly subscribers can read the conditions behind the booking guarantee", () => {
    for (const site of [true, false]) {
      for (const currentPlan of [undefined, "solo"] as const) {
        const html = renderToStaticMarkup(createElement(PricingCards, { site, currentPlan }));
        expect(html.replace(/<[^>]*>/g, "")).toContain(GUARANTEE);
        expect(html).toContain('href="/minimum-booking-guarantee"');
        expect(html).not.toContain("full refund");
      }
    }
  });

  // New customers are charged $49 for 2 months at checkout, then $49 a month.
  // The card is where they read that before they pay.
  test("the two-month total and renewal price are clear before checkout, without a third price", () => {
    for (const site of [true, false]) {
      const html = renderToStaticMarkup(createElement(PricingCards, { site, offerLiveAtBuild: true }));
      const card = html.split("</article>")[0];
      const beforeCheckout = card.split('href="/checkout')[0];
      expect(beforeCheckout.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ")).toContain("2 months for $49 Then $49/month");
      expect(card).not.toContain("$98");
      expect(card).toContain('href="/minimum-booking-guarantee"');
      expect(card).toContain("Get Pro");
      expect(html).toContain("New customers pay $49 for the first 2 months, then $49 a month.");
    }
  });

  test("the marketing header leads to the offer inside Pro without starting checkout", () => {
    viewer = { regular: false };
    const header = renderToStaticMarkup(createElement(ProOfferHeader));
    expect(header).toContain("1 month free on Pro");
    expect(header).toContain("Ends 6 January");
    expect(header).toContain('href="/pricing#pro"');
    expect(header).not.toContain("/checkout");
    for (const site of [true, false]) {
      const html = renderToStaticMarkup(createElement(PricingCards, { site, offerLiveAtBuild: true }));
      const [pro, enterprise] = html.split("<article").slice(1);
      expect(pro).toContain('id="pro"');
      expect(pro).toContain("1 month free");
      expect(pro).toContain("Ends 6 January");
      expect(enterprise).not.toContain("1 month free");
    }
  });

  test("the header never sells a new-customer discount to a current or past customer", () => {
    for (const customer of [{ regular: true }, { regular: false, plan: "solo" }, { regular: false, plan: "lifetime" }, { regular: false, plan: "enterprise" }] as const) {
      viewer = customer;
      expect(renderToStaticMarkup(createElement(ProOfferHeader))).toBe("");
    }
  });

  test("Enterprise shows what changes from Pro without repeating shared benefits", () => {
    const [pro, enterprise] = pricingPlans;
    expect(enterprise.includes).toContain("Everything in Pro");
    expect(enterprise.features.filter((feature) => pro.features.includes(feature))).toEqual([]);
    expect(pro.features).toContain("Unlimited leads");
    expect(pro.features).toContain("API access");
    expect(enterprise.features).toContain("Unlimited AI agents");
    expect(enterprise.features).toContain("Unlimited campaigns");
    expect(enterprise.features).toContain("Managed campaigns");
  });

  test("buyers who pay the regular price never see the banner or the two-month saving, including after expiry", () => {
    const regularCases = [
      { regular: true },
      { currentPlan: "solo" },
      { currentPlan: "lifetime" },
      { currentPlan: "enterprise" },
      { offerLiveAtBuild: false },
    ] as const;
    for (const site of [true, false]) {
      for (const props of regularCases) {
        const html = renderToStaticMarkup(createElement(PricingCards, { site, offerLiveAtBuild: true, ...props }));
        expect(html).not.toContain("New Year offer");
        expect(html).not.toContain("1 month free");
        expect(html).not.toContain("Ends 6 January");
        expect(html).not.toContain("$98");
        expect(html).not.toContain("2 months for");
        expect(html).not.toContain("for 2 months");
        expect(html).not.toContain("Then $49/month");
        expect(html).not.toContain("New customers pay");
        expect(html).toContain("/month");
      }
    }
  });

  test("one month free means two months cost exactly one regular month", () => {
    const pro = pricingPlans.find((plan) => plan.name === "Pro")!;
    expect(pro.intro?.price).toBe(`2 months for ${pro.price.replace("/month", "")}`);
  });
});
