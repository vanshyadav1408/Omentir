"use client";

import { useUser } from "@clerk/nextjs";
import { useEffect, useState } from "react";
import PricingCards from "./pricing-cards";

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
  const { isSignedIn } = useUser();
  const [plan, setPlan] = useState<"solo" | "lifetime" | "enterprise" | undefined>(undefined);
  const [paidBefore, setPaidBefore] = useState(false);

  useEffect(() => {
    if (!isSignedIn) return;

    let ignore = false;
    fetch("/api/billing/plan")
      .then((response) => (response.ok ? response.json() : null))
      .then((payload) => {
        if (ignore) return;
        if (payload?.paidBefore === true) setPaidBefore(true);
        if (
          payload?.plan === "solo" ||
          payload?.plan === "lifetime" ||
          payload?.plan === "enterprise"
        ) {
          setPlan(payload.plan);
        }
      })
      .catch(() => {});

    return () => {
      ignore = true;
    };
  }, [isSignedIn]);

  return <PricingCards className={className} currentPlan={plan} regular={paidBefore} site={site} offerLiveAtBuild={offerLive} />;
}
