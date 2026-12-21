// Single source of truth for plan cards. Rendered on the public pricing page
// (pricing-cards.tsx) and the onboarding paywall (onboarding/step-upgrade.tsx),
// so prices, limits, and checkout links can never drift between the two.
//
// Limit rows (accounts, agents, leads, campaigns) are derived from
// commercialPlanLimits in plan-limits.ts so marketing and enforcement stay aligned.
import { limitFeatureLines } from "@/lib/plan-limits";

export type PricingPlan = {
  name: string;
  price: string;
  cadence: string;
  // What a first-time buyer pays in place of `price`, shown as the amount
  // with `term` beside it. Past customers and subscribers see `price`.
  // `label` is the offer's headline over the card, `ends` the line under it
  // that says when the offer is over, and `was` the regular price of the same
  // months, shown struck through. The cards stop showing all of it when
  // 23 December ends on the visitor's clock (christmasOfferEndsHere).
  intro?: { price: string; term: string; was?: string; label?: string; ends?: string };
  cta: string;
  href: string;
  featured: boolean;
  includes?: string;
  features: string[];
};

// The public Pro plan renders its enforceable product limits from
// commercialPlanLimits("solo"). User allowances are part of the public plan
// packaging and are listed explicitly below.
const proLimitFeatures = limitFeatureLines("solo").filter(
  (feature) => feature !== "1 LinkedIn account",
);

const planFeatures = [
  "1 user",
  "1 LinkedIn account",
  ...proLimitFeatures,
  "AI automated campaigns",
  "API access",
  "Email customer support",
];

const enterpriseFeatures = [
  "Unlimited users",
  "Unlimited LinkedIn accounts",
  ...limitFeatureLines("enterprise").filter(
    (feature) => feature !== "Unlimited LinkedIn accounts",
  ),
  "AI automated campaigns",
  "API access",
  "Email customer support",
  "Single sign-on (SSO)",
  "Dedicated onboarding",
  "Priority support",
];

export const pricingPlans: PricingPlan[] = [
  {
    name: "Pro",
    price: "$49/month",
    // The offer checkout gives new customers until the end of 23 December
    // (CHRISTMAS_OFFER_ENDS_AT in src/lib/whop-plan-selection.ts). The cards
    // drop it by themselves when that day ends for the visitor. The site's
    // FAQs, titles and llms.txt state it too and do not: when the offer ends,
    // put that copy back to the regular price and remove this.
    intro: {
      price: "$49",
      was: "$98",
      term: "for 2 months, then $49/month",
      label: "1 month free",
      ends: "Ends 23 December",
    },
    cadence: "",
    cta: "Start Now",
    href: "/checkout?plan=solo",
    featured: true,
    includes: "Everything you need, guaranteed",
    features: planFeatures,
  },
  {
    name: "Enterprise",
    price: "Custom",
    cadence: "",
    cta: "Book a call",
    href: "/demo",
    featured: false,
    includes: "Everything in Pro, for your whole team",
    features: enterpriseFeatures,
  },
];
