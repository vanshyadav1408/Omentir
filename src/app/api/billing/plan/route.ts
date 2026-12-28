import { auth } from "@/lib/server/auth";
import { NextResponse } from "next/server";
import { getWorkspace } from "@/lib/server/data";
import { hasActiveSubscription } from "@/lib/server/subscription";
import { isLocalMode } from "@/lib/runtime-mode";
import { isPastCustomerStatus } from "@/lib/whop-plan-selection";

export const dynamic = "force-dynamic";

// Lightweight viewer-plan lookup for plan-aware pricing cards on public
// pages. Unlike /api/billing/status, this never calls Whop: one Firestore
// read, no recovery side effects. Only an ACTIVE plan is reported - a
// cancelled Basic subscriber must see the default "Start Now" CTAs, not
// "Your current plan".
export async function GET() {
  if (isLocalMode()) return new NextResponse(null, { status: 404 });
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ plan: null }, { status: 401 });
  }

  const workspace = await getWorkspace(userId);
  if (!hasActiveSubscription(workspace)) {
    // A past customer is charged the regular price, so the cards show that.
    return NextResponse.json({ plan: null, paidBefore: isPastCustomerStatus(workspace.billing?.status) });
  }

  // Only plans with a card on the pricing page can be marked. Legacy Startup
  // workspaces report null and see the default CTAs, at the regular price that
  // checkout charges every subscriber.
  const plan = workspace.billing?.plan;
  return NextResponse.json({
    plan:
      plan === "solo" || plan === "lifetime" || plan === "enterprise"
        ? plan
        : null,
    paidBefore: true,
  });
}
