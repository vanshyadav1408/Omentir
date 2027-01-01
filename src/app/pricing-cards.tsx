"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { pricingPlans as plans, type PricingPlan } from "@/app/pricing-plans";
import { localePath } from "@/app/site-locale";
import { useSiteLocale } from "@/app/site-locale-context";
import { proOfferEndsHere } from "@/lib/whop-plan-selection";
import { useProOfferLive } from "./pro-offer";

function CheckIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className="h-[1lh] w-3.5 shrink-0"
    >
      <path
        d="M3.5 8.5 6.5 11.5 12.5 4.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function BookingGuarantee({ enterprise }: { enterprise: boolean }) {
  const { locale, t } = useSiteLocale();
  const label = enterprise ? t("Booking guarantee") : t("3 bookings a week");
  return (
    <Link
      href={localePath(locale, "/minimum-booking-guarantee")}
      className="cal-price-guarantee"
      aria-label={enterprise ? label : `${label} (${t("Minimum Booking Guarantee")})`}
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 2 20 5.6V12c0 4.6-4.1 8-8 10-3.9-2-8-5.4-8-10V5.6Z" />
        <path d="m8.5 11.5 2.5 2.6 4.8-5" />
      </svg>
      {label}
    </Link>
  );
}

function ArrowIcon() {
  return (
    <svg viewBox="0 0 20 20" fill="none" aria-hidden="true" className="h-5 w-5 shrink-0">
      <path d="M4 10h11M11 5.5 15.5 10 11 14.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

type CurrentPlan = "solo" | "lifetime" | "enterprise";
type PlanKey = "solo" | "enterprise";

function planKeyFromHref(href: string): PlanKey {
  return href.includes("plan=solo") ? "solo" : "enterprise";
}

// Checkout gets a plain link on purpose: next/link prefetches it, and every
// GET of /checkout creates a Whop checkout and logs checkout_started, so people
// who only looked at the price were counted as buyers who gave up.
function PlanLink({ href, className, children }: { href: string; className: string; children: ReactNode }) {
  if (href.startsWith("http")) {
    return <a href={href} target="_blank" rel="noopener noreferrer" className={className}>{children}</a>;
  }
  return href.startsWith("/checkout") ? (
    <a href={href} className={className}>
      {children}
    </a>
  ) : (
    <Link href={href} className={className}>
      {children}
    </Link>
  );
}

function PricingCard({
  plan,
  offer,
  currentPlan,
  subscribeCta,
  href = plan.href,
  site,
}: {
  plan: PricingPlan;
  /** This viewer gets the offer price. It changes the price line only: the
   *  card looks the same to everyone, subscribers included. */
  offer: boolean;
  currentPlan?: CurrentPlan;
  subscribeCta?: string;
  href?: string;
  site?: boolean;
}) {
  const { locale, t } = useSiteLocale();
  const intro = offer ? plan.intro : undefined;
  const planKey = planKeyFromHref(plan.href);
  const cta = planKey === "solo" && subscribeCta ? subscribeCta : plan.cta;
  // Lifetime members already have Pro, with their own refund terms.
  const covered = currentPlan === "lifetime" && planKey === "solo";
  const current = currentPlan === planKey || covered;
  const monthly = plan.price.match(/^(\$\d+)\/month$/);
  // The cutoff is midnight on the first day back at the regular price.
  const lastOfferDay = intro ? new Date(proOfferEndsHere().getTime() - 1) : null;
  const note = covered ? (
    t("Your lifetime plan includes everything in Pro.")
  ) : lastOfferDay ? (
    <span className="@max-xs:tracking-tight">
      {t(`Then ${plan.price}`)} ·{" "}
      <span className="whitespace-nowrap">
        {t("Offer ends")} {lastOfferDay.toLocaleDateString(locale, { dateStyle: "medium" })}
      </span>
    </span>
  ) : planKey === "enterprise"
    ? t("For teams of any size")
    : null;

  // The signed-in upgrade page keeps its Material buttons below the features.
  const buttonClass = site
    ? `cal-price-cta${current ? " is-current" : ""}`
    : `m3-btn h-11 w-full text-sm ${current ? "m3-btn-outlined cursor-default" : "m3-btn-filled"}`;
  const button = current ? (
    <span className={buttonClass}>{t("Your current plan")}</span>
  ) : (
    <PlanLink href={href} className={buttonClass}>
      {t(cta)}
      {site ? <ArrowIcon /> : null}
    </PlanLink>
  );

  return (
    <article id={planKey === "solo" ? "pro" : undefined} className={`cal-price${site ? "" : " cal-price-app"}`}>
      <div className="cal-price-top">
        <div className="cal-price-heading">
          <h2>{t(plan.name)}</h2>
          {currentPlan !== "lifetime" ? <BookingGuarantee enterprise={planKey === "enterprise"} /> : null}
        </div>
        <div>
          <p className="cal-price-amount">
            {intro ? (
              t(intro.price)
            ) : monthly ? (
              <>{monthly[1]}<small>/{t("month")}</small></>
            ) : (
              t(plan.price)
            )}
          </p>
          {note ? <p className="cal-price-note">{note}</p> : null}
        </div>
        {site ? button : null}
      </div>
      <div className="cal-price-body">
        <p className="cal-price-includes">{t(plan.includes)}</p>
        <ul className="cal-price-features">
          {plan.features.map((feature) => (
            <li key={feature}>
              <CheckIcon />
              <span>{t(feature)}</span>
            </li>
          ))}
        </ul>
        {site ? null : <div className="mt-auto pt-8">{button}</div>}
      </div>
    </article>
  );
}

export function SettingsProCard() {
  const offer = useProOfferLive();
  const pro = plans.find((plan) => plan.name === "Pro")!;
  return (
    <div className="cal-price-wide">
      <PricingCard plan={pro} offer={offer} site subscribeCta="Subscribe" href="/upgrade" />
    </div>
  );
}

export default function PricingCards({
  className = "",
  currentPlan,
  regular,
  subscribeCta,
  site,
  offerLiveAtBuild,
}: {
  className?: string;
  currentPlan?: CurrentPlan;
  /** A subscriber. They see the offer like everyone else, unless their plan
   *  has no card here: Get Pro then starts the regular checkout
   *  (chooseCheckoutOffer), so the card must show the price they would pay. */
  regular?: boolean;
  subscribeCta?: string;
  site?: boolean;
  /** On a cached page, whether the offer was on when the page was built. The
   *  first paint in the browser has to match that HTML. */
  offerLiveAtBuild?: boolean;
}) {
  const { t } = useSiteLocale();
  const offerLive = useProOfferLive(offerLiveAtBuild);
  const offer = offerLive && !(regular && !currentPlan);
  return (
    <div className={className}>
      <div className="cal-price-grid">
        {plans.map((plan) => (
          <PricingCard key={plan.name} plan={plan} offer={offer} currentPlan={currentPlan} subscribeCta={subscribeCta} site={site} />
        ))}
      </div>
      {/* Billing terms people should see before they subscribe. Keep it true to
          the Terms of Service: Whop checkout adds no tax today, so this does
          not say "plus tax". */}
      <p className="mx-auto mt-6 max-w-3xl text-center text-[13px] leading-5 text-[var(--md-sys-color-on-surface-variant)]">
        {offer
          ? t(
              "Prices are in US dollars. You pay $49 for the first 2 months, then $49 a month. Pro renews every month until you cancel. Cancel anytime in Settings, under Subscription, before your renewal date to avoid the next charge. Cancelling does not refund past payments.",
            )
          : t(
              "Prices are in US dollars. Pro renews every month until you cancel. Cancel anytime in Settings, under Subscription, before your renewal date to avoid the next charge. Cancelling does not refund past payments.",
            )}
      </p>
    </div>
  );
}
