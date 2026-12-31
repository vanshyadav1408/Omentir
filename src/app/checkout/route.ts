import { auth, currentUser } from "@/lib/server/auth";
import { NextRequest, NextResponse } from "next/server";
import {
  PRO_PROMO_ON,
  getProPromoPlanId,
  getWhopCheckoutPlanId,
  getWhopClient,
  isChristmasLinkLive,
  type BillingPlan,
} from "@/lib/server/whop";
import { isLocalMode } from "@/lib/runtime-mode";
import { authPath } from "@/lib/auth-return";
import { getAppBaseUrl } from "@/lib/server/runtime-config";
import { attributionFromCookieHeader, attributionMetadata, attributionProperties } from "@/lib/referral-attribution";
import { capturePostHogEvent } from "@/lib/posthog-server";
import { resolveOwnedActiveWorkspace } from "@/lib/server/active-workspace";
import { hasActiveSubscription } from "@/lib/server/subscription";
import { chooseCheckoutOffer, isProOfferLive } from "@/lib/whop-plan-selection";

export const dynamic = "force-dynamic";

// Behind a reverse proxy, request.url origin is often localhost:3000 — never
// use it for browser redirects. Prefer the configured public APP_BASE_URL.
export async function GET(request: NextRequest) {
  if (isLocalMode()) return new NextResponse(null, { status: 404 });
  const { userId } = await auth();
  const appUrl = getAppBaseUrl();

  if (!userId) {
    // PostHog's cookie keeps the account id after sign-out, so a browser that
    // has signed in before gets the login page. Each page links to the other.
    const returning = request.cookies.getAll().some(({ name, value }) =>
      name.startsWith("ph_") && /"distinct_id":"user_/.test(value));
    // Without `next` they end on the dashboard after signing in and never pay.
    return NextResponse.redirect(new URL(authPath(returning ? "/login" : "/signup", `/checkout${request.nextUrl.search}`), appUrl));
  }

  try {
    const requestedPlan = request.nextUrl.searchParams.get("plan");
    // Retired plans must never silently turn into a Pro checkout. Existing
    // subscribers retain their access through billing reconciliation instead.
    if (requestedPlan && requestedPlan !== "solo") {
      return NextResponse.redirect(new URL("/pricing", appUrl));
    }
    const plan: BillingPlan = "solo";
    // Both promotions use the same $49 plan. The original Christmas link has
    // its own deadline.
    const promoLive = PRO_PROMO_ON;
    const promoPlanId = promoLive ? getProPromoPlanId() : undefined;
    const workspace = await resolveOwnedActiveWorkspace(userId);
    const subscribed = hasActiveSubscription(workspace);
    // The plan cards offer these plans no checkout, but someone who was signed
    // out when they pressed Get Pro arrives here anyway. Never sell them a
    // second membership. Legacy Startup can still move to Pro.
    const currentPlan = workspace.billing?.plan;
    if (subscribed && (currentPlan === "solo" || currentPlan === "lifetime" || currentPlan === "enterprise")) {
      return NextResponse.redirect(new URL("/overview", appUrl));
    }
    const christmasLink = request.nextUrl.searchParams.get("promo") === "christmas" && isChristmasLinkLive();
    const offer = chooseCheckoutOffer({
      promoLive,
      defaultLive: isProOfferLive(),
      promoConfigured: Boolean(promoPlanId),
      promoLink: christmasLink,
      subscribed,
    });
    if (offer === "already-subscribed") {
      return NextResponse.redirect(new URL("/overview", appUrl));
    }
    // After Google sign-in the app router fetches this URL before opening it.
    // It cannot follow a redirect to Whop, so answer the fetch with nothing: the
    // router then loads the URL as a page, and only that creates a checkout.
    if (request.headers.get("sec-fetch-dest") === "empty") {
      return new NextResponse(null, { status: 204 });
    }
    const planId = offer === "regular" ? await getWhopCheckoutPlanId(plan) : promoPlanId;
    if (!planId) {
      // The regular checkout would charge $49 for one month instead of two.
      throw new Error("WHOP_CHRISTMAS_PLAN_ID is not configured; cannot start the promotional checkout.");
    }
    const promo = offer === "promo" ? (christmasLink ? "christmas-2026" : "new-year-2027") : undefined;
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
        ...(promo ? { promo } : {}),
        ...attributionMetadata(attribution),
      },
    });

    if (!checkout.purchase_url) {
      throw new Error("Whop checkout configuration returned no purchase_url.");
    }

    // Whop collects the upfront fee today. The trial delays the first
    // recurring charge, so a missing trial could make $98 due immediately.
    const terms = checkout.plan;
    if (promo && (
      checkout.mode !== "payment" ||
      terms?.id !== planId ||
      terms.plan_type !== "renewal" ||
      terms.currency !== "usd" ||
      terms.initial_price !== 49 ||
      terms.trial_period_days !== 60 ||
      terms.renewal_price !== 49 ||
      terms.billing_period !== 30 ||
      terms.expiration_days !== null
    )) {
      throw new Error("Whop checkout does not match the $49 Pro offer for 60 days, then $49 monthly.");
    }

    await capturePostHogEvent({
      event: "checkout_started",
      distinctId: userId,
      insertId: `checkout_started:${checkout.id || userId}`,
      properties: {
        plan,
        promo,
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
