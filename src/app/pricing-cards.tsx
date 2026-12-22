"use client";

import Link from "next/link";
import { useSyncExternalStore, type ReactNode } from "react";
import { pricingPlans as plans, type PricingPlan } from "@/app/pricing-plans";
import { useSiteLocale } from "@/app/site-locale-context";
import { christmasOfferEndsHere, isChristmasOfferLive } from "@/lib/whop-plan-selection";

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

const SNOW = "#f4f6fa";
const tenth = (n: number) => Math.round(n * 10) / 10;

/** A pine `h` tall and `w` wide that stands on `y`: overlapping tiers on a
 *  short trunk, each with snow on its tip. */
function Pine({ x, y, h, w }: { x: number; y: number; h: number; w: number }) {
  const tiers = h > 44 ? 4 : 3;
  const tierHeight = (h * 0.92) / (1 + (tiers - 1) * 0.55);
  return (
    <g>
      <rect x={tenth(x - w * 0.06)} y={tenth(y - h * 0.12)} width={tenth(w * 0.12)} height={tenth(h * 0.12 + 2)} fill="#6b3f22" />
      {Array.from({ length: tiers }, (_, tier) => {
        const half = (w / 2) * (1 - (tier * 0.62) / (tiers - 1));
        const base = y - h * 0.08 - tier * tierHeight * 0.55;
        const tip = base - tierHeight;
        const snowHalf = tenth(half * 0.56);
        const snowEdge = tenth(tip + tierHeight * 0.56);
        return (
          <g key={tier}>
            <path d={`M${tenth(x - half)} ${tenth(base)}L${x} ${tenth(tip)}L${tenth(x + half)} ${tenth(base)}Z`} fill={tier ? "#33a06c" : "#2a8a5e"} />
            <path
              d={`M${x} ${tenth(tip)}L${x + snowHalf} ${snowEdge}Q${x} ${tenth(tip + tierHeight * 0.36)} ${x - snowHalf} ${snowEdge}Z`}
              fill={SNOW}
            />
          </g>
        );
      })}
    </g>
  );
}

/** A hut 34 wide (times `s`) that stands on `y`: chimney with smoke, wall, a
 *  lit window, a door and snow on the roof. */
function Hut({ x, y, s = 1 }: { x: number; y: number; s?: number }) {
  return (
    <g transform={`translate(${x} ${y}) scale(${s})`}>
      <g className="cal-offer-smoke" fill="#fff">
        <circle cx="27" cy="-40" r="2.2" />
        <circle cx="29.5" cy="-45.5" r="2.8" />
        <circle cx="26.5" cy="-51.5" r="3.4" />
      </g>
      <rect x="24" y="-33" width="5.5" height="12" fill="#8a4f2c" />
      <rect x="23" y="-35.5" width="7.5" height="3.2" rx="1.6" fill={SNOW} />
      <path d="M0 -14L17 -25L34 -14V2H0Z" fill="#c8894f" />
      <circle className="cal-offer-glow" cx="24" cy="-7" r="9.5" fill="#ffd66b" />
      <rect x="19.5" y="-11" width="9" height="7.5" rx="1" fill="#ffd66b" />
      <path d="M24 -11V-3.5M19.5 -7.2H28.5" stroke="#b9772f" strokeWidth="0.9" />
      <rect x="6" y="-9.5" width="7" height="11.5" rx="0.8" fill="#6b3a1f" />
      <path d="M-4 -13L17 -30.5L38 -13L35 -9.5L17 -23.5L-1 -9.5Z" fill={SNOW} />
    </g>
  );
}

// Stars over the village: x, y, radius.
const STARS = [
  [14, 37, 1], [58, 35.5, 0.8], [112, 38, 1.1], [166, 35, 0.8], [218, 38, 1],
  [244, 58, 0.9], [300, 44, 1.1], [316, 62, 0.8], [350, 40, 1], [378, 56, 1.1], [394, 41, 0.8],
];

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
  const left = Math.max(0, Math.floor(christmasOfferEndsHere().getTime() / 1000) - now);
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

/** The offer's banner across the top of its card: the headline and the time
 *  left on a night sky, beside a snowy village. The two tall pines stand
 *  higher than the card. The snow under it all hangs over the card's own top.
 *  Styled by `.cal-offer-scene`. */
function OfferScene({ headline, ends }: { headline: string; ends?: string }) {
  return (
    <div className="cal-offer-scene">
      {/* 440 by 122: the card's top edge is y = 30 and the band ends at 122. */}
      <svg viewBox="0 0 440 122" aria-hidden="true">
        {STARS.map(([x, y, r], index) => (
          <circle key={index} className="cal-offer-star" cx={x} cy={y} r={r} fill="#fff" style={{ animationDelay: `${tenth(-index * 0.7)}s` }} />
        ))}
        <path className="cal-offer-star" d="M250 40Q250 46 256 46Q250 46 250 52Q250 46 244 46Q250 46 250 40Z" fill="#ffd66b" />
        <path d="M0 112C50 96 110 94 170 102S300 96 440 90V122H0Z" fill="#fff" opacity="0.14" />
        <Pine x={270} y={109} h={84} w={28} />
        <Hut x={286} y={108} />
        <Pine x={334} y={109} h={52} w={22} />
        <Hut x={362} y={108} s={1.12} />
        <Pine x={418} y={109} h={100} w={30} />
        <Pine x={352} y={110} h={28} w={15} />
        <path
          d="M0 108C30 102 70 103 110 107S190 112 240 108S330 103 380 105S425 108 440 106V120C436 126 428 129 420 125C412 120 402 121 394 125C386 130 374 131 366 125C358 119 346 120 338 124C330 128 318 128 310 123C302 118 288 120 280 125C272 130 258 131 250 124C242 118 228 120 218 124C208 128 196 128 188 123C180 118 166 120 158 125C150 130 138 130 130 124C122 118 108 120 98 124C88 128 76 128 68 123C60 119 48 120 40 125C32 130 20 130 12 124C6 120 2 119 0 120Z"
          fill={SNOW}
        />
      </svg>
      <div className="cal-offer-copy">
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
  const timer = setTimeout(onEnd, Math.max(0, christmasOfferEndsHere().getTime() - Date.now()));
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
  // The cards stop showing the offer when its timer runs out, at the end of
  // 24 December on the visitor's own clock (christmasOfferEndsHere). The
  // server goes by checkout's end, and the visitor's clock takes over once
  // the page is live in the browser.
  const offerLive = useSyncExternalStore(
    subscribeToOfferEnd,
    () => Date.now() < christmasOfferEndsHere().getTime(),
    () => offerLiveAtBuild ?? isChristmasOfferLive(),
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
