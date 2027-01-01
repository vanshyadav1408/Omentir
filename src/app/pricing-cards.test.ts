import { describe, expect, mock, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { pricingPlans } from "./pricing-plans";

// Marks what next/link renders, so a test can tell it from a plain link.
mock.module("next/link", () => ({
  default: (props: Record<string, unknown>) => createElement("a", { ...props, "data-next-link": "" }),
}));
const { default: PricingCards } = await import("./pricing-cards");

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

  // Buyers are charged $49 for 2 months at checkout, then $49 a month.
  // The card is where they read that before they pay.
  test("the two-month total and renewal price are clear before checkout, without a third price", () => {
    for (const site of [true, false]) {
      const html = renderToStaticMarkup(createElement(PricingCards, { site, offerLiveAtBuild: true }));
      const card = html.split("</article>")[0];
      const beforeCheckout = card.split('href="/checkout')[0];
      expect(beforeCheckout.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ")).toContain("2 months for $49 Then $49/month");
      expect(beforeCheckout).toContain("Offer ends Jan 6, 2027");
      expect(card).not.toContain("$98");
      expect(card).toContain('href="/minimum-booking-guarantee"');
      expect(card).toContain("Get Pro");
      expect(html).toContain("You pay $49 for the first 2 months, then $49 a month.");
    }
  });

  test("the offer changes the Pro price without putting a promotion above the plan name", () => {
    for (const site of [true, false]) {
      const html = renderToStaticMarkup(createElement(PricingCards, { site, offerLiveAtBuild: true }));
      const [pro, enterprise] = html.split("</article>");
      expect(pro).toContain('id="pro"');
      expect(pro.replace(/<[^>]*>/g, "")).toStartWith("Pro");
      expect(pro).toContain("2 months for $49");
      expect(enterprise).not.toContain("2 months for $49");
      expect(enterprise).not.toContain("Offer ends");
      expect(html).not.toContain("1 month free");
      expect(html).not.toContain('role="timer"');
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

  // Subscribers used to get a regular-price page of their own. The site is
  // meant to look the same to everyone, so they see the New Year price too. It
  // costs them nothing: checkout sells no second plan to a Pro, lifetime or
  // Enterprise account (src/app/checkout/route.ts).
  test("subscribers see the same New Year price as a visitor while the offer runs", () => {
    for (const site of [true, false]) {
      for (const currentPlan of ["solo", "lifetime", "enterprise"] as const) {
        const html = renderToStaticMarkup(createElement(PricingCards, { site, offerLiveAtBuild: true, currentPlan, regular: true }));
        const pro = html.split("</article>")[0];
        expect(pro).toContain("2 months for $49");
        expect(html).toContain("You pay $49 for the first 2 months, then $49 a month.");
        // Their own plan is never offered back to them as a purchase.
        if (currentPlan !== "enterprise") expect(html).not.toContain("/checkout");
      }
    }
  });

  // Get Pro starts the regular $49 checkout for a subscriber on a plan with no
  // card (chooseCheckoutOffer), so two months for $49 would be a price they
  // could not get.
  test("a buyer whom checkout charges the regular price never sees the two-month saving, and nobody does after expiry", () => {
    const regularCases = [
      { regular: true },
      { offerLiveAtBuild: false },
      { offerLiveAtBuild: false, currentPlan: "solo", regular: true },
      { offerLiveAtBuild: false, currentPlan: "lifetime", regular: true },
      { offerLiveAtBuild: false, currentPlan: "enterprise", regular: true },
    ] as const;
    for (const site of [true, false]) {
      for (const props of regularCases) {
        const html = renderToStaticMarkup(createElement(PricingCards, { site, offerLiveAtBuild: true, ...props }));
        expect(html).not.toContain("New Year offer");
        expect(html).not.toContain("1 month free");
        expect(html).not.toContain("Offer ends");
        expect(html).not.toContain("$98");
        expect(html).not.toContain("2 months for");
        expect(html).not.toContain("for 2 months");
        expect(html).not.toContain("Then $49/month");
        expect(html).not.toContain("You pay $49");
        expect(html).toContain("/month");
      }
    }
  });

  // A subscriber's pricing page once went flat grey beside the gold one a
  // visitor saw, which made paying look like a downgrade. Who is looking, and
  // whether an offer is on, may change the price line and never the card.
  test("every viewer gets the same card and the same buy button, during the offer and after it", () => {
    const classOf = (tag: string) => tag.match(/class="([^"]*)"/)![1];
    const cards = (html: string) => (html.match(/<article [^>]*>/g) ?? []).map(classOf);
    const buyButtons = (html: string) => (html.match(/<a [^>]*href="\/(?:checkout|demo)[^>]*>/g) ?? []).map(classOf);
    const viewers = [{}, { currentPlan: "solo" }, { currentPlan: "lifetime" }, { currentPlan: "enterprise" }, { regular: true }] as const;
    for (const site of [true, false]) {
      const visitor = renderToStaticMarkup(createElement(PricingCards, { site, offerLiveAtBuild: true }));
      expect(cards(visitor)).toHaveLength(2);
      const [buyButton] = buyButtons(visitor);
      for (const offerLiveAtBuild of [true, false]) {
        for (const viewer of viewers) {
          const html = renderToStaticMarkup(createElement(PricingCards, { site, offerLiveAtBuild, ...viewer }));
          expect(cards(html)).toEqual(cards(visitor));
          expect(buyButtons(html).length).toBeGreaterThan(0);
          for (const button of buyButtons(html)) expect(button).toBe(buyButton);
        }
      }
    }
  });

  test("one month free means two months cost exactly one regular month", () => {
    const pro = pricingPlans.find((plan) => plan.name === "Pro")!;
    expect(pro.intro?.price).toBe(`2 months for ${pro.price.replace("/month", "")}`);
  });
});
