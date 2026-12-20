import { describe, expect, test } from "bun:test";
import { chooseCheckoutPlan, type WhopPlanCandidate } from "./whop-plan-selection";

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
  id: "plan_christmas",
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
