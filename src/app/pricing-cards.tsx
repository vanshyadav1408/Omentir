"use client";

import Link from "next/link";
import { useId, useSyncExternalStore, type ReactNode } from "react";
import { pricingPlans as plans, type PricingPlan } from "@/app/pricing-plans";
import { useSiteLocale } from "@/app/site-locale-context";
import { isProOfferLive, proOfferEndsHere } from "@/lib/whop-plan-selection";

function CheckIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className="h-[1lh] w-3.5 shrink-0 text-[var(--md-sys-color-on-surface)]"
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

function Firework({ id }: { id: string }) {
  return (
    <g id={id} fill="currentColor">
      {Array.from({ length: 8 }, (_, i) => (
        <g key={i} transform={`rotate(${i * 45})`}>
          <path d="M0 -8V-35M0 -39V-42M4 -12L10 -29M6 -7L21 -34M23 -38L24 -40" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          <path d="M5 -5L16 -15M3 -17L6 -37M9 -10L24 -27" fill="none" stroke="#fff6dc" strokeWidth="1" />
          <circle cy="-48" r="1.6" />
          <circle cx="12" cy="-35" r="1.3" />
          <circle cx="17" cy="-22" r="1.1" fill="#fff6dc" />
        </g>
      ))}
      <circle r="3" fill="#fff6dc" />
    </g>
  );
}

const subscribeEachSecond = (onTick: () => void) => {
  const timer = setInterval(onTick, 1000);
  return () => clearInterval(timer);
};

/** The time left until the offer ends on the visitor's own clock, in days,
 *  hours, minutes and seconds. The server cannot know that clock, so it and
 *  the first paint show the end date in words (`text`), and the timer takes
 *  over once the page is live in the browser. Screen readers keep the words:
 *  a figure that changes every second is no use read aloud. */
function OfferCountdown({ text }: { text: string }) {
  const { t } = useSiteLocale();
  const now = useSyncExternalStore(
    subscribeEachSecond,
    () => Math.floor(Date.now() / 1000),
    () => null,
  );
  if (now === null) return <p className="cal-offer-ends">{text}</p>;
  const left = Math.max(0, Math.floor(proOfferEndsHere().getTime() / 1000) - now);
  const parts: [number, string][] = [
    [Math.floor(left / 86400), "d"],
    [Math.floor(left / 3600) % 24, "h"],
    [Math.floor(left / 60) % 60, "m"],
    [left % 60, "s"],
  ];
  return (
    <p className="cal-offer-ends">
      <span className="sr-only">{text}</span>
      <span className="cal-offer-timer" aria-hidden="true">
        {parts.map(([value, unit]) => (
          <span key={unit}>
            <b>{String(value).padStart(2, "0")}</b>
            {t(unit)}
          </span>
        ))}
      </span>
    </p>
  );
}

function OfferScene({ headline, ends }: { headline: string; ends?: string }) {
  const { t } = useSiteLocale();
  const firework = useId();
  return (
    <div className="cal-offer-scene">
      <svg viewBox="0 0 440 128" aria-hidden="true">
        <defs>
          <Firework id={firework} />
        </defs>
        <path d="M218 33h.1M280 13h.1M390 72h.1M234 103h.1M305 85h.1M420 83h.1M368 17h.1M407 10h.1M266 38h.1M355 89h.1" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" />
        <path d="M237 10q0 6 6 6-6 0-6 6 0-6-6-6 6 0 6-6M284 81q0 5 5 5-5 0-5 5 0-5-5-5 5 0 5-5M424 63q0 6 6 6-6 0-6 6 0-6-6-6 6 0 6-6" fill="#ffe4a0" />
        <path d="M296 115Q300 82 324 52M265 114Q264 87 251 65M387 107Q383 68 402 36" fill="none" stroke="#ffde99" strokeDasharray="1 3" strokeLinecap="round" />
        <g transform="translate(324 52) rotate(9)">
          <use href={`#${firework}`} color="#ffd071" />
        </g>
        <g transform="translate(251 65) scale(.54)">
          <use href={`#${firework}`} color="#e1bcff" style={{ animationDelay: "-1.8s" }} />
        </g>
        <g transform="translate(402 36) rotate(-8) scale(.64)">
          <use href={`#${firework}`} color="#ffad99" style={{ animationDelay: "-3.6s" }} />
        </g>

        {/* Layered rooftops and lit windows. */}
        <path d="M171 128v-6h25v-6h9v-8h12v4h6v-12h12v14h12v-8h13v-8h15v11h25v-5h6v-9h9v-6h7v10h18v7h13v-8h32v-8h10v-9h9v18h19v-7h17v36Z" fill="#393966" />
        <path d="M192 128v-5h17v-4h16v-6h13v-5h5v-9h8v9h5v8h9v-12h17v-5h11v10h9v-9h12v15h6v-10h12V88h5V80h7v8h4v18h9V90h4V78h4V68h6v10h4v12h4v19h12V97h14v10h9V85h12v13h6v-4h8v34Z" fill="#101933" />
        <path d="M368 68V53M365 73h6M361 80h14M333 93h14M414 86h12" stroke="#ffe19e" strokeWidth="1.5" />
        <path d="M242 112h12m14-4h12m3-4h9m12 1h10m19-7h14m13-5h17m-17 5h17m15 4h11m12-10h10m-10 5h10M228 118h10m37-5h16m32-2h10m5-7h9m22 0h6m22 4h6m25-4h10" stroke="#ffd184" strokeWidth="2" strokeDasharray="2 3" />
      </svg>
      <div className="cal-offer-copy">
        <p className="cal-offer-label">{t("New Year offer")}</p>
        <p className="cal-offer-headline">{headline}</p>
        {ends ? <OfferCountdown text={ends} /> : null}
      </div>
    </div>
  );
}

function PlanPrice({
  price,
  cadence,
  intro,
  site,
}: {
  price: string;
  cadence: string;
  intro?: PricingPlan["intro"];
  site?: boolean;
}) {
  const amountClass = site
    ? "text-[1.75rem] font-normal tracking-tight text-[var(--md-sys-color-on-surface)] md:text-[2rem]"
    : "text-4xl font-semibold tracking-tight text-[var(--md-sys-color-on-surface)] md:text-5xl";
  if (intro) {
    return (
      <div className="mt-3 flex flex-wrap items-baseline gap-x-1.5">
        <span className={amountClass}>{intro.price}</span>
        {intro.was ? <s className="cal-price-was">{intro.was}</s> : null}
        <span className="text-base font-medium text-[var(--md-sys-color-on-surface-variant)]">
          {intro.term}
        </span>
      </div>
    );
  }
  const monthly = price.match(/^(\$\d+)(\/month)$/);
  if (monthly) {
    return (
      <div className="mt-3 flex items-baseline gap-0.5">
        <span className={amountClass}>
          {monthly[1]}
        </span>
        <span className="text-base font-medium text-[var(--md-sys-color-on-surface-variant)] md:text-lg">
          {monthly[2]}
        </span>
      </div>
    );
  }

  return (
    <div className="mt-3 flex items-baseline gap-1">
      <span className={amountClass}>
        {price}
      </span>
      {cadence ? (
        <span className="text-base font-medium text-[var(--md-sys-color-on-surface-variant)]">
          {cadence}
        </span>
      ) : null}
    </div>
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

/** Marketing card: a white top (name, note, price, arrow button) on a cream
 *  card that holds the feature list. The featured plan sits in a gradient
 *  frame with a label. Styled by `.cal-price-*`. */
function SitePricingCard({
  plan,
  intro,
  cta,
  current,
}: {
  plan: PricingPlan;
  intro?: PricingPlan["intro"];
  cta: string;
  current: boolean;
}) {
  const { t } = useSiteLocale();
  const monthly = plan.price.match(/^(\$\d+)\/(month)$/);
  const buttonClass = `cal-price-cta${plan.featured ? " is-primary" : ""}`;

  const card = (
    <article className={`cal-price${intro?.label ? " cal-offer-card" : ""}`}>
      {intro?.label ? <OfferScene headline={t(intro.label)} ends={intro.ends ? t(intro.ends) : undefined} /> : null}
      <div className="cal-price-top">
        <h2 className="cal-price-name">{t(plan.name)}</h2>
        <p className="cal-price-note">
          {planKeyFromHref(plan.href) === "solo"
            ? t("Get 3 bookings weekly or receive a full refund.")
            : t("Get managed campaigns with bookings guarantees.")}
        </p>
        <p className="cal-price-amount">
          {intro ? (
            <>
              {intro.price}
              <small>
                {intro.was ? <s className="cal-price-was">{intro.was}</s> : null}
                {t(intro.term)}
              </small>
            </>
          ) : monthly ? (
            <>
              {monthly[1]}
              <small>/{t(monthly[2])}</small>
            </>
          ) : (
            t(plan.price)
          )}
        </p>
        {current ? (
          <span className="cal-price-cta is-current">{t("Your current plan")}</span>
        ) : plan.href.startsWith("http") ? (
          <a href={plan.href} target="_blank" rel="noopener noreferrer" className={buttonClass}>
            {t(cta)}
            <ArrowIcon />
          </a>
        ) : (
          <PlanLink href={plan.href} className={buttonClass}>
            {t(cta)}
            <ArrowIcon />
          </PlanLink>
        )}
      </div>
      <div className="cal-price-body">
        {plan.includes ? <p className="cal-price-includes">{t(plan.includes)}</p> : null}
        <ul className="cal-price-features">
          {plan.features.map((feature) => (
            <li key={feature}>
              <CheckIcon />
              <span>{t(feature)}</span>
            </li>
          ))}
        </ul>
      </div>
    </article>
  );

  if (!plan.featured) return card;
  return (
    <div className="cal-price-frame">
      <p className="cal-price-flag">{t("Best for solo founders")}</p>
      {card}
    </div>
  );
}

function PricingCard({
  plan,
  offer,
  currentPlan,
  subscribeCta,
  site,
}: {
  plan: PricingPlan;
  offer: boolean;
  currentPlan?: CurrentPlan;
  subscribeCta?: string;
  site?: boolean;
}) {
  const intro = offer ? plan.intro : undefined;
  const planKey = planKeyFromHref(plan.href);
  const cta = planKey === "solo" && subscribeCta ? subscribeCta : plan.cta;
  const isCurrent = currentPlan === planKey;
  // Legacy lifetime members remain covered by the Pro feature set, so the
  // card must never offer them a redundant monthly subscription.
  const isCoveredByLegacyPlan = currentPlan === "lifetime" && planKey === "solo";
  // Marketing /pricing uses Cursor's 44px pills; the in-app upgrade screens
  // keep the full-width Material buttons.
  if (site) {
    return <SitePricingCard plan={plan} intro={intro} cta={cta} current={isCurrent || isCoveredByLegacyPlan} />;
  }

  const ctaClass = site
    ? `site-btn ${plan.featured ? "site-btn-primary" : "site-btn-secondary"}`
    : `m3-btn h-11 w-full cursor-pointer text-sm ${
        plan.featured ? "m3-btn-filled" : "m3-btn-outlined"
      }`;

  return (
    <article
      className={
        site
          ? "site-price-card w-full text-left"
          : // A plain string, then the offer's classes: Tailwind does not see
            // a class that runs straight into a `${`.
            "flex h-full w-full flex-col rounded-2xl border border-[var(--md-sys-color-outline-variant)] bg-[var(--md-sys-color-surface-container)] p-5 text-left text-[var(--md-sys-color-on-surface)] md:p-7" +
            (intro?.label ? " cal-offer-card cal-offer-app" : "")
      }
    >
      {intro?.label ? <OfferScene headline={intro.label} ends={intro.ends} /> : null}
      <h2
        className={
          site
            ? "text-lg font-normal text-[var(--md-sys-color-on-surface)]"
            : "text-lg font-semibold tracking-tight text-[var(--md-sys-color-on-surface)] md:text-xl"
        }
      >
        {plan.name}
      </h2>

      <PlanPrice price={plan.price} cadence={plan.cadence} intro={intro} site={site} />

      {planKey === "solo" ? (
        <p className="mt-3 max-w-xs text-sm leading-6 text-[var(--md-sys-color-on-surface-variant)]">
          {/* The bookings guarantee belongs to the monthly plan. A lifetime
              purchase is refunded on its own terms (AppSumo's, for a license),
              so this card must not promise it to a lifetime holder. */}
          {isCoveredByLegacyPlan
            ? "Your lifetime plan includes everything in Pro."
            : "Get 3 bookings weekly or receive a full refund."}
        </p>
      ) : (
        <p className="mt-3 max-w-xs text-sm leading-6 text-[var(--md-sys-color-on-surface-variant)]">
          Get managed campaigns with bookings guarantees.
        </p>
      )}

      {plan.includes ? (
        <p
          className={`mb-4 mt-8 text-sm ${
            site
              ? "text-[var(--md-sys-color-on-surface-variant)]"
              : "font-medium text-[var(--md-sys-color-on-surface)]"
          }`}
        >
          {plan.includes}
        </p>
      ) : (
        <div className="mt-8" />
      )}

      <ul className="space-y-3">
        {plan.features.map((feature) => (
          <li
            key={feature}
            className={`flex items-start gap-3 text-sm leading-6 ${
              site ? "text-[var(--md-sys-color-on-surface)]" : "text-[var(--md-sys-color-on-surface-variant)]"
            }`}
          >
            <CheckIcon />
            <span>{feature}</span>
          </li>
        ))}
      </ul>

      <div className="mt-auto pt-8">
        {isCurrent || isCoveredByLegacyPlan ? (
          <span
            className={
              site
                ? "site-btn site-btn-outline cursor-default"
                : "m3-btn m3-btn-outlined h-11 w-full cursor-default border-[var(--md-sys-color-outline)] bg-[var(--md-sys-color-surface-container-high)] text-sm text-[var(--md-sys-color-on-surface-variant)]"
            }
          >
            Your current plan
          </span>
        ) : plan.href.startsWith("http") ? (
          <a href={plan.href} target="_blank" rel="noopener noreferrer" className={ctaClass}>
            {cta}
          </a>
        ) : (
          <PlanLink href={plan.href} className={ctaClass}>
            {cta}
          </PlanLink>
        )}
      </div>
    </article>
  );
}

// Wakes the cards at the moment the offer ends, so an open page drops it then.
const subscribeToOfferEnd = (onEnd: () => void) => {
  const timer = setTimeout(onEnd, Math.max(0, proOfferEndsHere().getTime() - Date.now()));
  return () => clearTimeout(timer);
};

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
  /** A past customer. Checkout starts them on the regular price
   *  (chooseCheckoutOffer), so the cards must not show the new-customer offer. */
  regular?: boolean;
  subscribeCta?: string;
  site?: boolean;
  /** On a cached page, whether the offer was on when the page was built. The
   *  first paint in the browser has to match that HTML. */
  offerLiveAtBuild?: boolean;
}) {
  const { t } = useSiteLocale();
  // The server goes by checkout's end. Once the page is live in the browser
  // the cards stop showing the offer when the visitor's countdown runs out.
  const offerLive = useSyncExternalStore(
    subscribeToOfferEnd,
    () => Date.now() < proOfferEndsHere().getTime(),
    () => offerLiveAtBuild ?? isProOfferLive(),
  );
  // Subscribers already pay the regular price, so they see it too.
  const offer = !regular && !currentPlan && offerLive;
  return (
    <div className={className}>
      <div
        className={
          site
            ? `cal-price-grid${offer ? " has-offer" : ""}`
            : "grid w-full grid-cols-1 items-stretch gap-4 md:grid-cols-2 md:gap-5"
        }
      >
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
              "Prices are in US dollars. New customers pay $49 for the first 2 months, then $49 a month. Pro renews every month until you cancel. Cancel anytime in Settings, under Subscription, before your renewal date to avoid the next charge. Cancelling does not refund past payments.",
            )
          : t(
              "Prices are in US dollars. Pro renews every month until you cancel. Cancel anytime in Settings, under Subscription, before your renewal date to avoid the next charge. Cancelling does not refund past payments.",
            )}
      </p>
    </div>
  );
}
