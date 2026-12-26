"use client";

import { useSyncExternalStore } from "react";
import { useSiteLocale } from "./site-locale-context";
import { isProOfferLive, proOfferEndsHere } from "@/lib/whop-plan-selection";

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

const subscribeEachSecond = (onTick: () => void) => {
  const timer = setInterval(onTick, 1000);
  return () => clearInterval(timer);
};

// The date stays visible. Only the browser knows the visitor's local time,
// and screen readers don't need to announce the countdown every second.
export function OfferCountdown() {
  const { t } = useSiteLocale();
  const now = useSyncExternalStore(
    subscribeEachSecond,
    () => Math.floor(Date.now() / 1000),
    () => null,
  );
  if (now === null) return null;
  const left = Math.max(0, Math.floor(proOfferEndsHere().getTime() / 1000) - now);
  const parts: [number, string][] = [
    [Math.floor(left / 86400), "d"],
    [Math.floor(left / 3600) % 24, "h"],
    [Math.floor(left / 60) % 60, "m"],
    [left % 60, "s"],
  ];
  return (
    <span className="cal-offer-timer" aria-hidden="true">
      {parts.map(([value, unit]) => (
        <span key={unit}>
          <b>{String(value).padStart(2, "0")}</b>
          {t(unit)}
        </span>
      ))}
    </span>
  );
}
