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

export type CheckoutOffer = "promo" | "regular" | "already-subscribed" | "promo-unavailable";

/**
 * Which checkout a buyer gets while a promo plan is on offer. New customers
 * get it by default. The promo link gives it to anyone without a plan, so it
 * can also be handed to past customers.
 */
export function chooseCheckoutOffer(buyer: {
  promoLive: boolean;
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
  return "promo";
}
