import { auth, currentUser } from "@/lib/server/auth";
import { NextRequest, NextResponse } from "next/server";
import {
  CHRISTMAS_PROMO_ON,
  getChristmasPromoPlanId,
  getWhopCheckoutPlanId,
  getWhopClient,
  isChristmasLinkLive,
  type BillingPlan,
} from "@/lib/server/whop";
import { isLocalMode } from "@/lib/runtime-mode";
import { getAppBaseUrl } from "@/lib/server/runtime-config";
import { attributionFromCookieHeader, attributionMetadata, attributionProperties } from "@/lib/referral-attribution";
import { capturePostHogEvent } from "@/lib/posthog-server";
import { resolveOwnedActiveWorkspace } from "@/lib/server/active-workspace";
import { hasActiveSubscription } from "@/lib/server/subscription";
import { chooseCheckoutOffer } from "@/lib/whop-plan-selection";

export const dynamic = "force-dynamic";

// Behind a reverse proxy, request.url origin is often localhost:3000 — never
// use it for browser redirects. Prefer the configured public APP_BASE_URL.
export async function GET(request: NextRequest) {
  if (isLocalMode()) return new NextResponse(null, { status: 404 });
  const { userId } = await auth();
  const appUrl = getAppBaseUrl();

  if (!userId) {
    return NextResponse.redirect(new URL("/signup", appUrl));
  }

  try {
    const requestedPlan = request.nextUrl.searchParams.get("plan");
    // Retired plans must never silently turn into a Pro checkout. Existing
    // subscribers retain their access through billing reconciliation instead.
    if (requestedPlan && requestedPlan !== "solo") {
      return NextResponse.redirect(new URL("/pricing", appUrl));
    }
    const plan: BillingPlan = "solo";
    // Christmas offer: $49 today covers 2 months, then $49 a month. New
    // customers get it by default until it is turned off. ?promo=christmas
    // gives it to anyone without a plan until that link's end date; after
    // that the link is the normal checkout.
    const promoLive = CHRISTMAS_PROMO_ON;
    const christmasPlanId = promoLive ? getChristmasPromoPlanId() : undefined;
    const workspace = promoLive ? await resolveOwnedActiveWorkspace(userId) : null;
    const billingStatus = workspace?.billing?.status;
    const offer = chooseCheckoutOffer({
      promoLive,
      promoConfigured: Boolean(christmasPlanId),
      promoLink: request.nextUrl.searchParams.get("promo") === "christmas" && isChristmasLinkLive(),
      subscribed: workspace ? hasActiveSubscription(workspace) : false,
      paidBefore: billingStatus === "cancelled" || billingStatus === "expired" || billingStatus === "suspended",
    });
    if (offer === "already-subscribed") {
      return NextResponse.redirect(new URL("/overview", appUrl));
    }
    if (offer === "promo-unavailable") {
      // The regular checkout would charge $49 for one month instead of two.
      throw new Error("WHOP_CHRISTMAS_PLAN_ID is not configured; cannot start the Christmas checkout.");
    }
    const christmas = offer === "promo";
    const planId = christmas && christmasPlanId ? christmasPlanId : await getWhopCheckoutPlanId(plan);
    const user = await currentUser();
    const email = user?.primaryEmailAddress?.emailAddress;
    const successUrl = new URL("/subscription-creation-successful", appUrl);
    const attribution = attributionFromCookieHeader(request.headers.get("cookie"));

    // @whop/sdk 0.0.42 removed the source_url attribution field from
    // checkout configurations; there is no replacement.
    const checkout = await getWhopClient().checkoutConfigurations.create({
      plan_id: planId,
      redirect_url: successUrl.toString(),
      metadata: {
        workspaceId: userId,
        clerkUserId: userId,
        email,
        plan,
        ...(christmas ? { promo: "christmas-2026" } : {}),
        ...attributionMetadata(attribution),
      },
    });

    if (!checkout.purchase_url) {
      throw new Error("Whop checkout configuration returned no purchase_url.");
    }

    await capturePostHogEvent({
      event: "checkout_started",
      distinctId: userId,
      insertId: `checkout_started:${checkout.id || userId}`,
      properties: {
        plan,
        promo: christmas ? "christmas-2026" : undefined,
        email,
        ...(attribution ? attributionProperties(attribution) : {}),
      },
    });

    // Whop hosted checkout prefills the email field from the `email` query param:
    // https://docs.whop.com/manage-your-business/payment-processing/checkout-branding
    const checkoutUrl = new URL(checkout.purchase_url, "https://whop.com");
    if (email) {
      checkoutUrl.searchParams.set("email", email);
    }

    return NextResponse.redirect(checkoutUrl);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Whop checkout failed.";
    console.error("[checkout] Whop checkout configuration failed:", message);

    return NextResponse.json({ error: "Checkout failed to start." }, { status: 502 });
  }
}
