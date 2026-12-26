"use client";

import Link from "next/link";
import { useSyncExternalStore } from "react";
import { localePath } from "./site-locale";
import { useSiteLocale } from "./site-locale-context";
import { usePricingPlan } from "./use-pricing-plan";
import { PRO_OFFER_ENDS_AT, isProOfferLive, proOfferEndsHere } from "@/lib/whop-plan-selection";

// Wakes the cards at the moment the offer ends, so an open page drops it then.
const subscribeToOfferEnd = (onEnd: () => void) => {
  const timer = setTimeout(onEnd, Math.max(0, proOfferEndsHere().getTime() - Date.now()));
  return () => clearTimeout(timer);
};

export function useProOfferLive(offerLiveAtBuild?: boolean) {
  return useSyncExternalStore(
    subscribeToOfferEnd,
    () => Date.now() < proOfferEndsHere().getTime(),
    () => offerLiveAtBuild ?? isProOfferLive(),
  );
}

// Closing the banner is remembered in this browser, so it stays closed on
// every page and visit.
const CLOSED_KEY = "omentir:offer-banner-closed";
const closeListeners = new Set<() => void>();
let closedOnThisPage = false;

function subscribeToClose(onClose: () => void) {
  closeListeners.add(onClose);
  return () => {
    closeListeners.delete(onClose);
  };
}

function bannerClosed() {
  if (closedOnThisPage) return true;
  try {
    return localStorage.getItem(CLOSED_KEY) === "1";
  } catch {
    return false;
  }
}

function closeBanner() {
  closedOnThisPage = true;
  try {
    localStorage.setItem(CLOSED_KEY, "1");
  } catch {
    // Storage is blocked: the banner stays closed until the page reloads.
  }
  for (const notify of closeListeners) notify();
}

// Cached HTML can outlive local midnight or a dismissal. A Clerk cookie only
// reserves space before paint. The plan lookup still decides eligibility.
const prepareBanner = String.raw`(function(bar){
  try {
    if (Date.now() >= Date.parse("${PRO_OFFER_ENDS_AT.slice(0, 10)}T00:00:00") || localStorage.getItem("${CLOSED_KEY}") === "1") {
      bar.className = "hidden";
      return;
    }
  } catch {}
  try {
    if (/(?:^|;\s*)(?:__session|__client_uat)(?:_[^=;]+)?=(?!0(?:;|$))[^;]+/.test(document.cookie)) {
      bar.dataset.pending = "plan";
    }
  } catch {}
})(document.currentScript.parentElement)`;

// MarketingHeader only includes this banner when the offer is live at build time.
export function ProOfferBanner() {
  const { locale, t } = useSiteLocale();
  const live = useProOfferLive(true);
  const { plan, regular, pending } = usePricingPlan();
  const closed = useSyncExternalStore(subscribeToClose, bannerClosed, () => false);
  if (!live || closed || plan) return null;
  if (pending === "plan") return <div className="cal-offer-banner" data-pending="plan" />;
  if (regular) return null;

  return (
    <div className="cal-offer-banner" data-pending={pending} suppressHydrationWarning>
      {pending === "auth" ? (
        <script
          type={typeof window === "undefined" ? "text/javascript" : "text/plain"}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{ __html: prepareBanner }}
        />
      ) : null}
      <Link href={localePath(locale, "/pricing#pro")}>
        <strong>{t("New Year Offer: Get 1 Month of Omentir for Free")}</strong>
        <span className="cal-banner-action">
          <span>{t("Get started")}</span>
          <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
            <path d="M6.5 4.5 10 8l-3.5 3.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
      </Link>
      <button type="button" aria-label={t("Close")} onClick={closeBanner}>
        <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
          <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  );
}
