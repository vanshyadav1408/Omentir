"use client";

import { useUser } from "@clerk/nextjs";
import { useEffect, useSyncExternalStore } from "react";

type ViewerPlan = {
  plan?: "solo" | "lifetime" | "enterprise";
  /** Pays the regular price, so must not see the new-customer offer. */
  regular: boolean;
};

// A signed-in visitor sees the offer until the lookup says otherwise. Waiting
// for it made the gold appear a second after the page, on every page. Checkout
// decides the price on the server, so nobody is charged by what this shows.
const newCustomer: ViewerPlan = { regular: false };

// Remembers a viewer who does not get the offer ("<user id> <plan>"), so later
// pages leave it out from the first paint.
export const SAVED_VIEWER_KEY = "omentir:regular-price-viewer";
export const SIGNED_IN_COOKIE = /(?:^|;\s*)(?:__session|__client_uat)(?:_[^=;]+)?=(?!0(?:;|$))[^;]+/;

const listeners = new Set<() => void>();
let saved: string | null | undefined;

function subscribe(onChange: () => void) {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

function readSaved() {
  if (!SIGNED_IN_COOKIE.test(document.cookie)) return null;
  if (saved === undefined) {
    try {
      saved = localStorage.getItem(SAVED_VIEWER_KEY);
    } catch {
      saved = null;
    }
  }
  return saved;
}

function save(viewer: string | null) {
  saved = viewer;
  try {
    if (viewer) localStorage.setItem(SAVED_VIEWER_KEY, viewer);
    else localStorage.removeItem(SAVED_VIEWER_KEY);
  } catch {
    // Storage is blocked: remembered until the page reloads.
  }
  for (const notify of listeners) notify();
}

// Share only in-flight reads for the same account.
const pending = new Set<string>();

async function refreshPlan(userId: string) {
  if (pending.has(userId)) return;
  pending.add(userId);
  try {
    const response = await fetch("/api/billing/plan");
    if (!response.ok) return;
    const { plan, paidBefore } = await response.json();
    save(plan || paidBefore ? `${userId} ${plan ?? ""}` : null);
  } catch {
    // Keep what the page already shows.
  } finally {
    pending.delete(userId);
  }
}

export function usePricingPlan(): ViewerPlan {
  const { user, isLoaded } = useUser();
  const userId = user?.id;
  const viewer = useSyncExternalStore(subscribe, readSaved, () => null);

  useEffect(() => {
    if (userId) void refreshPlan(userId);
  }, [userId]);

  if (!viewer) return newCustomer;
  const [savedUserId, plan] = viewer.split(" ");
  if (isLoaded && savedUserId !== userId) return newCustomer;
  return {
    plan: plan === "solo" || plan === "lifetime" || plan === "enterprise" ? plan : undefined,
    regular: true,
  };
}
