"use client";

import { useUser } from "@clerk/nextjs";
import { useEffect, useState } from "react";

type ViewerPlan = {
  plan?: "solo" | "lifetime" | "enterprise";
  regular: boolean;
};

// Share the header and cards' simultaneous read without caching a subscriber's
// status across navigations or accounts.
const pending = new Map<string, Promise<ViewerPlan>>();

function fetchPlan(userId: string) {
  const existing = pending.get(userId);
  if (existing) return existing;
  const request = fetch("/api/billing/plan")
    .then(async (response): Promise<ViewerPlan> => {
      if (!response.ok) return { regular: true };
      const { plan, paidBefore } = await response.json();
      return {
        plan: plan === "solo" || plan === "lifetime" || plan === "enterprise" ? plan : undefined,
        regular: paidBefore === true,
      };
    })
    .catch(() => ({ regular: true }))
    .finally(() => pending.delete(userId));
  pending.set(userId, request);
  return request;
}

export function usePricingPlan(enabled = true): ViewerPlan {
  const { user } = useUser();
  const userId = enabled ? user?.id : undefined;
  const [viewer, setViewer] = useState<{ userId: string; result: ViewerPlan }>();

  useEffect(() => {
    if (!userId) return;
    let ignore = false;
    fetchPlan(userId).then((result) => {
      if (!ignore) setViewer({ userId, result });
    });
    return () => {
      ignore = true;
    };
  }, [userId]);

  if (!userId) return { regular: false };
  // Never promise a discount to a signed-in visitor before eligibility is known.
  return viewer?.userId === userId ? viewer.result : { regular: true };
}
