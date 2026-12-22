import { describe, expect, test } from "bun:test";
import { ZH } from "@/app/site-messages";
import {
  atTodaysPrice,
  CHRISTMAS_OFFER_ENDS_AT,
  chooseCheckoutOffer,
  christmasOfferEndsHere,
  isChristmasOfferLive,
  chooseCheckoutPlan,
  isPastCustomerStatus,
  type WhopPlanCandidate,
} from "./whop-plan-selection";

const regular: WhopPlanCandidate = {
  id: "plan_regular",
  created_at: "2026-07-06T00:00:00Z",
  member_count: 3,
  plan_type: "renewal",
  release_method: "buy_now",
  visibility: "hidden",
  initial_price: 0,
  trial_period_days: null,
};

// The Christmas plan lives on the Pro product: $49 upfront plus a 60-day trial.
const christmas: WhopPlanCandidate = {
  ...regular,
  id: "plan_promo",
  created_at: "2026-12-20T00:00:00Z",
  initial_price: 49,
  trial_period_days: 60,
};

describe("chooseCheckoutPlan", () => {
  test("a promo plan that outsells the regular plan never becomes the regular Pro checkout, or every buyer after Christmas would get 2 months for $49", () => {
    const plans = [{ ...christmas, member_count: 40 }, regular];
    expect(chooseCheckoutPlan(plans, { includeHidden: true, requireOmentirTitle: false })?.id).toBe(
      "plan_regular",
    );
  });

  test("a plan with only a trial or only an upfront charge is also skipped, since either changes what a regular buyer pays", () => {
    const trialOnly = { ...christmas, id: "plan_trial", initial_price: 0, member_count: 9 };
    const upfrontOnly = { ...christmas, id: "plan_upfront", trial_period_days: null, member_count: 9 };
    expect(
      chooseCheckoutPlan([trialOnly, upfrontOnly, regular], { includeHidden: true, requireOmentirTitle: false })?.id,
    ).toBe("plan_regular");
  });
});

describe("chooseCheckoutOffer", () => {
  // A first-time buyer, with the offer running and its plan id set.
  const newBuyer = { promoLive: true, defaultLive: true, promoConfigured: true, promoLink: false, subscribed: false, paidBefore: false };

  test("a new customer gets the offer from the normal checkout button, with no special link", () => {
    expect(chooseCheckoutOffer(newBuyer)).toBe("promo");
  });

  test("a past customer pays the regular price by default, or cancelling and buying again would renew the offer forever, but the link still gives it to them", () => {
    expect(chooseCheckoutOffer({ ...newBuyer, paidBefore: true })).toBe("regular");
    expect(chooseCheckoutOffer({ ...newBuyer, paidBefore: true, promoLink: true })).toBe("promo");
  });

  test("a current subscriber is never sold the offer on top of their plan", () => {
    expect(chooseCheckoutOffer({ ...newBuyer, subscribed: true })).toBe("regular");
    expect(chooseCheckoutOffer({ ...newBuyer, subscribed: true, promoLink: true })).toBe("already-subscribed");
  });

  test("a missing plan id stops the link, which promised two months, but never a regular sale", () => {
    expect(chooseCheckoutOffer({ ...newBuyer, promoConfigured: false, promoLink: true })).toBe("promo-unavailable");
    expect(chooseCheckoutOffer({ ...newBuyer, promoConfigured: false })).toBe("regular");
  });

  // The cards say the offer ends on 24 December and show the regular price
  // from then on. Charging the offer price after that would make the date on
  // the card a lie; charging the regular price before it would break the card.
  test("after its end date a new customer pays the regular price, and the link keeps working until its own end date", () => {
    expect(chooseCheckoutOffer({ ...newBuyer, defaultLive: false })).toBe("regular");
    expect(chooseCheckoutOffer({ ...newBuyer, defaultLive: false, promoLink: true })).toBe("promo");
  });

  test("the offer runs through 24 December everywhere on Earth and stops the moment that day is over", () => {
    // 23:59 on 24 December in UTC-12, the last place where it is still the 24th.
    expect(isChristmasOfferLive(new Date("2026-12-25T11:59:00Z"))).toBe(true);
    expect(isChristmasOfferLive(new Date(CHRISTMAS_OFFER_ENDS_AT))).toBe(false);
  });

  // The card's timer runs on the visitor's clock and checkout on the server's.
  // If a timer could still be running after checkout's end, that visitor
  // would see 2 months for $49 and be charged for one.
  test("the timer on the cards never runs past checkout's end, wherever the visitor is", () => {
    const zone = process.env.TZ;
    try {
      for (const tz of ["Pacific/Kiritimati", "Asia/Kolkata", "UTC", "America/Los_Angeles", "Etc/GMT+12"]) {
        process.env.TZ = tz;
        const end = christmasOfferEndsHere();
        expect(end.getTime()).toBeLessThanOrEqual(new Date(CHRISTMAS_OFFER_ENDS_AT).getTime());
        // It is the visitor's own midnight at the end of the 24th.
        expect([end.getFullYear(), end.getMonth(), end.getDate(), end.getHours(), end.getMinutes()]).toEqual([2026, 11, 25, 0, 0]);
      }
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  test("once the offer has ended everyone gets the regular checkout, link or not", () => {
    expect(chooseCheckoutOffer({ ...newBuyer, promoLive: false })).toBe("regular");
    expect(chooseCheckoutOffer({ ...newBuyer, promoLive: false, promoLink: true })).toBe("regular");
  });
});

// Checkout and the plan cards both ask this, so the price a buyer is shown is
// the price they are charged.
test("only an ended paid plan makes a past customer: someone who signed up and never paid is still new", () => {
  for (const status of ["cancelled", "expired", "suspended"]) expect(isPastCustomerStatus(status)).toBe(true);
  for (const status of [undefined, "pending", "approval_pending"]) expect(isPastCustomerStatus(status)).toBe(false);
});

// Checkout charges the regular price from the end date on. Copy that still
// promised 2 months for $49 then would sell a price nobody is charged.
describe("site copy that states the Pro price", () => {
  const during = new Date("2026-12-24T12:00:00Z");
  const after = new Date(CHRISTMAS_OFFER_ENDS_AT);

  test("it states the offer while checkout gives it, and only the regular price from the moment checkout stops", () => {
    for (const [offer, regular] of [
      ["Pro is $49 for your first 2 months, then $49/month. It includes one user.", "Pro is $49/month. It includes one user."],
      ["Pro is $49 for a new customer's first 2 months, then $49/month.", "Pro is $49/month."],
      ["2 months for $49, then $49/month. Three bookings a week.", "$49/month. Three bookings a week."],
      ["Omentir pricing: 2 months of Pro for $49, Enterprise custom", "Omentir pricing: Pro $49 a month, Enterprise custom"],
      ["with AI: 2 months of Pro for $49, then $49 a month. Enterprise", "with AI: Pro for $49 a month. Enterprise"],
    ]) {
      expect(atTodaysPrice(offer, during)).toBe(offer);
      expect(atTodaysPrice(offer, after)).toBe(regular);
    }
  });

  // A line with no Chinese version shows in English on the Chinese page.
  test("every line that states the offer has a Chinese version for after it too", () => {
    const changed = Object.keys(ZH).filter((line) => atTodaysPrice(line, after) !== line);
    expect(changed.length).toBeGreaterThanOrEqual(6);
    expect(changed.filter((line) => !(atTodaysPrice(line, after) in ZH))).toEqual([]);
  });
});
