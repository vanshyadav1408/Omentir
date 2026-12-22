export type WhopPlanCandidate = {
  id: string;
  created_at: string;
  member_count: number | null;
  plan_type: string;
  // @whop/sdk 0.0.42 types the plan's product as `unknown`, so the title is
  // narrowed at runtime instead of trusted from the type.
  product?: unknown;
  release_method: string;
  visibility: string;
  initial_price?: number | null;
  trial_period_days?: number | null;
};

function productTitle(product: unknown): string | undefined {
  if (product && typeof product === "object" && "title" in product) {
    const title = (product as { title?: unknown }).title;
    if (typeof title === "string") return title;
  }
  return undefined;
}

export function chooseCheckoutPlan(
  plans: WhopPlanCandidate[],
  options: { includeHidden?: boolean; requireOmentirTitle?: boolean } = {},
) {
  // Company-wide discovery must keep the title filter so a non-Omentir
  // product on the same Whop account cannot become checkout. Product-scoped
  // lookups already selected the product via WHOP_*_PLAN_ID, so a dashboard
  // rename (for example "Omentir Monthly" -> "Pro") must not block purchase.
  const requireOmentirTitle = options.requireOmentirTitle !== false;

  return plans
    .filter(
      (plan) =>
        plan.plan_type === "renewal" &&
        plan.release_method === "buy_now" &&
        // Promo plans (an upfront charge or a trial, like the Christmas plan)
        // share the Pro product. Ranking by members must never turn one of
        // them into the regular checkout.
        !(plan.initial_price ?? 0) &&
        !(plan.trial_period_days ?? 0) &&
        (options.includeHidden || plan.visibility === "visible") &&
        (!requireOmentirTitle ||
          (productTitle(plan.product)?.toLowerCase().includes("omentir") ?? true)),
    )
    .sort((a, b) => {
      const memberDelta = (b.member_count ?? 0) - (a.member_count ?? 0);
      if (memberDelta !== 0) return memberDelta;
      return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
    })[0];
}

/** A billing status left behind by a paid plan that has ended. */
export function isPastCustomerStatus(status: string | undefined) {
  return status === "cancelled" || status === "expired" || status === "suspended";
}

/**
 * When checkout stops giving new customers the Christmas offer by default: the
 * end of 24 December 2026 in the last time zone on Earth (UTC-12). Checkout
 * runs on the server and cannot see a buyer's clock, so it waits until that
 * day is over everywhere.
 */
export const CHRISTMAS_OFFER_ENDS_AT = "2026-12-25T12:00:00Z";

export function isChristmasOfferLive(now = new Date()) {
  return now < new Date(CHRISTMAS_OFFER_ENDS_AT);
}

// How the site words the offer, and the regular price that takes its place.
const OFFER_WORDING: [RegExp, string][] = [
  [/\$49 for (?:your|a new customer's) first 2 months, then \$49\/month/g, "$$49/month"],
  [/2 months for \$49, then \$49\/month/g, "$$49/month"],
  [/2 months of Pro for \$49, then \$49 a month/g, "Pro for $$49 a month"],
  [/2 months of Pro for \$49/g, "Pro $$49 a month"],
];

/**
 * Site copy at the price a new customer pays today: as written while checkout
 * gives them the offer, at the regular price once it stops. Call it while
 * rendering, never at module level, or a running server keeps the text it
 * started with.
 */
export function atTodaysPrice(text: string, now = new Date()) {
  if (isChristmasOfferLive(now)) return text;
  return OFFER_WORDING.reduce((copy, [offer, regular]) => copy.replace(offer, regular), text);
}

/**
 * When the plan cards stop showing the offer, and what their timer counts
 * down to: midnight at the end of 24 December on the visitor's own clock.
 * That is never later than checkout's end, so nobody is shown the offer and
 * then charged the regular price. A visitor whose own 24 December is over
 * sees the regular price while checkout still gives the offer until the day
 * has ended everywhere: that gap is in the buyer's favour.
 */
export function christmasOfferEndsHere() {
  const localMidnight = new Date(2026, 11, 25).getTime();
  return new Date(Math.min(localMidnight, new Date(CHRISTMAS_OFFER_ENDS_AT).getTime()));
}

export type CheckoutOffer = "promo" | "regular" | "already-subscribed" | "promo-unavailable";

/**
 * Which checkout a buyer gets while a promo plan is on offer. New customers
 * get it by default until the offer's end date. The promo link gives it to
 * anyone without a plan, so it can also be handed to past customers.
 */
export function chooseCheckoutOffer(buyer: {
  promoLive: boolean;
  /** The default offer for new customers has not reached its end date. */
  defaultLive: boolean;
  /** The promo plan's id is set in the env. */
  promoConfigured: boolean;
  /** Arrived through the promo link, which promises the offer, while the link is valid. */
  promoLink: boolean;
  subscribed: boolean;
  /** Held a paid plan earlier that has since ended. */
  paidBefore: boolean;
}): CheckoutOffer {
  if (!buyer.promoLive) return "regular";
  if (buyer.promoLink) {
    // A second membership would bill a current subscriber twice.
    if (buyer.subscribed) return "already-subscribed";
    // The link promised the offer: never sell the regular plan in its place.
    return buyer.promoConfigured ? "promo" : "promo-unavailable";
  }
  // Nobody was promised anything here, so a missing setting must not stop a
  // regular sale. Past customers pay the regular price, or cancelling and
  // buying again would renew the offer forever.
  if (buyer.subscribed || buyer.paidBefore || !buyer.promoConfigured) return "regular";
  // After the end date the cards show the regular price, so charge it.
  if (!buyer.defaultLive) return "regular";
  return "promo";
}
