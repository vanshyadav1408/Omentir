"use client";

import { useUser } from "@clerk/nextjs";
import { useEffect, useState } from "react";

type ViewerPlan = {
  plan?: "solo" | "lifetime" | "enterprise";
  regular: boolean;
  pending?: "auth" | "plan";
};

// Share only in-flight reads for the same account.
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

export function usePricingPlan(): ViewerPlan {
  const { user, isLoaded } = useUser();
  const userId = user?.id;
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

  if (!isLoaded) return { regular: false, pending: "auth" };
  if (!userId) return { regular: false };
  // Never promise a discount to a signed-in visitor before eligibility is known.
  return viewer?.userId === userId ? viewer.result : { regular: true, pending: "plan" };
}
