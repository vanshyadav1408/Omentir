// Single source of truth for plan cards. Rendered on the public pricing page
// (pricing-cards.tsx) and the onboarding paywall (onboarding/step-upgrade.tsx),
// so prices, limits, and checkout links can never drift between the two.
//
// Limit rows (accounts, agents, leads, campaigns) are derived from
// commercialPlanLimits in plan-limits.ts so marketing and enforcement stay aligned.
import { limitFeatureLines, limitUpgradeFeatureLines } from "@/lib/plan-limits";

export type PricingPlan = {
  name: string;
  price: string;
  // New customers see the whole introductory price first, then the monthly
  // price. The banner and offer end together at local midnight (proOfferEndsHere).
  intro?: { price: string; label: string; ends: string };
  cta: string;
  href: string;
  featured: boolean;
  includes: string;
  features: string[];
};

const planFeatures = [
  "1 user",
  ...limitFeatureLines("solo"),
  "AI campaign automation",
  "API access",
  "Email support",
];

const enterpriseFeatures = [
  "Unlimited users",
  ...limitUpgradeFeatureLines("enterprise", "solo"),
  "Managed campaigns",
  "Single sign-on (SSO)",
  "Dedicated onboarding",
  "Priority support",
];

export const pricingPlans: PricingPlan[] = [
  {
    name: "Pro",
    price: "$49/month",
    // Keep the displayed deadline in sync with src/lib/whop-plan-selection.ts.
    intro: {
      price: "2 months for $49",
      label: "1 month free on Pro",
      ends: "Ends 6 January",
    },
    cta: "Get Pro",
    href: "/checkout?plan=solo",
    featured: true,
    includes: "For solo founders",
    features: planFeatures,
  },
  {
    name: "Enterprise",
    price: "Custom pricing",
    cta: "Book a call",
    href: "/demo",
    featured: false,
    includes: "Everything in Pro, plus",
    features: enterpriseFeatures,
  },
];
