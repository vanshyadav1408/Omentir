"use client";

import { useEffect } from "react";
import PricingCards from "./pricing-cards";
import { usePricingPlan } from "./use-pricing-plan";

// Public pages (landing, /pricing) render statically for signed-out visitors,
// so the viewer's plan is resolved client-side: signed-out users never fetch
// and keep the default CTAs; signed-in subscribers get their plan card marked
// and upgrade/downgrade labels on the others.
export default function PlanAwarePricingCards({
  className,
  site,
  offerLive,
}: {
  className?: string;
  site?: boolean;
  /** Whether the offer was on when the server built this page. */
  offerLive?: boolean;
}) {
  const { plan, regular } = usePricingPlan();
  // The cards are this viewer's own now, so show them (prepareOffer hid them).
  useEffect(() => {
    delete document.documentElement.dataset.regularPrice;
  }, []);
  return <PricingCards className={className} currentPlan={plan} regular={regular} site={site} offerLiveAtBuild={offerLive} />;
}
