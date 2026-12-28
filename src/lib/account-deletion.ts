import type { WorkspaceBilling } from "@/lib/server/types";

type Billing = Pick<WorkspaceBilling, "provider" | "plan" | "status"> &
  Partial<Pick<WorkspaceBilling, "extraLinkedInSeats">>;

export function planRenewsOnWhop(billing: Billing | undefined) {
  return billing?.provider === "whop" && billing.status === "active" && billing.plan !== "lifetime";
}

// Deleting the Omentir account does not cancel anything on Whop, so a plan
// that still renews there would keep charging a login that no longer exists.
// The account can go once nothing renews: a Whop plan that ended, a one-time
// lifetime purchase, an AppSumo license, or access granted by hand. Extra
// LinkedIn seats are their own monthly Whop membership on any plan.
export function billingRenewsOnWhop(billing: Billing | undefined) {
  return (billing?.extraLinkedInSeats || 0) > 0 || planRenewsOnWhop(billing);
}
