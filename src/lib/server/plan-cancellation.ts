import "server-only";

import { currentUser } from "./auth";
import { verifiedUserEmails } from "./billing-sync";
import { getWorkspace, logAutomationRun, saveCancelOffer } from "./data";
import {
  applyWhopPromoCode,
  cancelWhopMembershipAtPeriodEnd,
  getWhopRenewal,
  listActiveWhopMembershipsByEmail,
  type WhopActiveMembership,
} from "./whop";

/**
 * Whether this login bought the membership. Same rule as the Whop webhook: the
 * workspace id our checkout stamped on it decides, and the buyer's email counts
 * only without one. billing.payerEmail is not proof (see verifiedUserEmails).
 */
function ownsMembership(membership: WhopActiveMembership, userId: string, verifiedEmails: string[]) {
  const buyer = membership.metadata?.workspaceId || membership.metadata?.clerkUserId;
  return buyer ? buyer === userId : verifiedEmails.includes(membership.payerEmail);
}

async function ownMonthlyMemberships(userId: string, { includeEnding = false } = {}) {
  const [workspace, user] = await Promise.all([getWorkspace(userId), currentUser()]);
  const verifiedEmails = verifiedUserEmails(user);
  const payerEmail = workspace.billing?.payerEmail?.trim().toLowerCase();
  const emails = new Set([...(payerEmail ? [payerEmail] : []), ...verifiedEmails]);

  // A plan with a failed payment is still being charged, and this is the only
  // place to stop it.
  const statuses = ["past_due" as const, ...(includeEnding ? (["canceling"] as const) : [])];
  const memberships = new Map<string, WhopActiveMembership>();
  for (const email of emails) {
    for (const membership of await listActiveWhopMembershipsByEmail(email, statuses)) {
      if (membership.plan === "lifetime" || !ownsMembership(membership, userId, verifiedEmails)) continue;
      memberships.set(membership.membershipId, membership);
    }
  }
  return { workspace, memberships: [...memberships.values()], membershipIds: [...memberships.keys()] };
}

/**
 * Stop this login's own monthly plan from renewing, without sending them to
 * Whop. Throws when no plan could be proven theirs, so the caller never claims
 * a cancellation that did not happen.
 */
export async function cancelOwnPlan(userId: string) {
  // Someone who cancelled and bought again can hold two plans at once. Stop
  // all of them, or the one left out keeps charging.
  const { membershipIds } = await ownMonthlyMemberships(userId);
  if (!membershipIds.length) throw new Error("No active monthly plan found for this account.");

  const periodEnds: string[] = [];
  for (const id of membershipIds) {
    const endsAt = await cancelWhopMembershipAtPeriodEnd(id);
    if (endsAt) periodEnds.push(endsAt);
    await logAutomationRun({
      workspaceId: userId,
      kind: "webhook",
      status: "completed",
      message: `Cancelled Whop membership ${id} at period end from Settings.`,
    });
  }
  return { endsAt: periodEnds.sort().at(-1) ?? null };
}

export type MembershipBilling = {
  manageUrl?: string;
  payerEmail?: string;
  currentPeriodEnd?: string;
  cancellation: { endsAt: string | null } | null;
};

function whopBillingLink(url?: string | null) {
  return url?.startsWith("https://whop.com/billing/manage/") ? url : undefined;
}

// Stored billing stays active until the paid period ends. Read cancellation
// and the buyer's billing link together, using the same ownership check.
export async function getPlanBilling(userId: string): Promise<MembershipBilling | null> {
  try {
    const { memberships } = await ownMonthlyMemberships(userId, { includeEnding: true });
    if (!memberships.length) return null;
    const renewing = memberships.filter((membership) => !membership.cancelAtPeriodEnd);
    if (renewing.length) {
      // Don't pick a billing link arbitrarily if several plans still charge.
      const plan = renewing.length === 1 ? renewing[0] : undefined;
      return {
        manageUrl: whopBillingLink(plan?.manageUrl),
        payerEmail: plan?.payerEmail,
        currentPeriodEnd: plan?.currentPeriodEnd,
        cancellation: null,
      };
    }
    const renewals = await Promise.all(memberships.map(({ membershipId }) => getWhopRenewal(membershipId)));
    const endsAt = renewals.flatMap((renewal) => renewal.current_period_end ?? []).sort().at(-1) ?? null;
    return { cancellation: { endsAt } };
  } catch (error) {
    // Settings must still open when Whop is down.
    console.error("[plan cancellation] Whop check failed:", error instanceof Error ? error.message : error);
    return null;
  }
}

/**
 * Whether a monthly plan still charges someone who now holds an AppSumo
 * license. Buying the license does not stop it.
 */
export async function hasRenewingMonthlyPlan(userId: string) {
  try {
    return (await ownMonthlyMemberships(userId)).memberships.some((membership) => !membership.cancelAtPeriodEnd);
  } catch (error) {
    console.error("[plan cancellation] Whop check failed:", error instanceof Error ? error.message : error);
    // Better to show a Cancel button with nothing behind it than hide a charge.
    return true;
  }
}

/** Stop this login's extra LinkedIn seats from renewing. Pro is not touched. */
export async function cancelOwnExtraSeats(userId: string) {
  const id = (await getWorkspace(userId)).billing?.seatMembershipId;
  if (!id) throw new Error("No extra seats found for this account.");
  const endsAt = await cancelWhopMembershipAtPeriodEnd(id);
  await logAutomationRun({
    workspaceId: userId,
    kind: "webhook",
    status: "completed",
    message: `Cancelled Whop extra seats ${id} at period end from Settings.`,
  });
  return { endsAt: endsAt ?? null };
}

/** Extra seats have a separate membership, even when the plan is a lifetime purchase. */
export async function getExtraSeatBilling(userId: string): Promise<MembershipBilling | null> {
  try {
    const id = (await getWorkspace(userId)).billing?.seatMembershipId;
    if (!id) return null;
    const renewal = await getWhopRenewal(id);
    return {
      manageUrl: whopBillingLink(renewal.manage_url),
      payerEmail: typeof renewal.metadata?.email === "string" ? renewal.metadata.email.trim() : undefined,
      cancellation: renewal.cancel_at_period_end ? { endsAt: renewal.current_period_end ?? null } : null,
    };
  } catch (error) {
    console.error("[plan cancellation] Whop seat check failed:", error instanceof Error ? error.message : error);
    return null;
  }
}

export type CancelOffer = { price: string; fullPrice: string; renewsAt: string };

function usd(amount: number) {
  return `$${Number.isInteger(amount) ? amount : amount.toFixed(2)}`;
}

/**
 * The code must take 50% off one payment and be limited to existing
 * memberships in Whop. No code set means no offer, which is the off switch.
 */
async function findCancelOffer(userId: string) {
  const code = process.env.WHOP_CANCEL_OFFER_CODE?.trim();
  if (!code) return null;
  const { workspace, membershipIds } = await ownMonthlyMemberships(userId);
  // With two plans, a discount on one would leave the other at full price.
  if (workspace.billing?.cancelOffer || membershipIds.length !== 1) return null;
  // An AppSumo license already gives them everything the monthly plan would.
  if (workspace.billing?.provider === "appsumo") return null;

  const [membershipId] = membershipIds;
  const renewal = await getWhopRenewal(membershipId);
  const fullPrice = Number(renewal.renewal_price?.amount);
  if (
    (renewal.status !== "active" && renewal.status !== "trialing") ||
    renewal.cancel_at_period_end ||
    renewal.promo_code_id ||
    !renewal.current_period_end ||
    renewal.renewal_price?.currency !== "usd" ||
    !(fullPrice > 0)
  ) {
    return null;
  }
  const offer: CancelOffer = {
    price: usd(fullPrice / 2),
    fullPrice: usd(fullPrice),
    renewsAt: renewal.current_period_end,
  };
  return { code, membershipId, offer };
}

/** The discount to show before cancelling, or null when this login cannot take one. */
export async function getCancelOffer(userId: string): Promise<CancelOffer | null> {
  return (await findCancelOffer(userId))?.offer ?? null;
}

export async function acceptCancelOffer(userId: string): Promise<CancelOffer> {
  const found = await findCancelOffer(userId);
  if (!found) throw new Error("This discount is no longer available.");
  const { code, membershipId, offer } = found;
  await applyWhopPromoCode(membershipId, code);
  try {
    await saveCancelOffer(userId, {
      price: offer.price,
      renewsAt: offer.renewsAt,
      usedAt: new Date().toISOString(),
    });
    await logAutomationRun({
      workspaceId: userId,
      kind: "webhook",
      status: "completed",
      message: `Applied the 50% cancel offer to Whop membership ${membershipId}.`,
    });
  } catch (error) {
    // The discount is already on. Saying it failed would push them to cancel.
    console.error("[cancel offer] applied but not saved:", membershipId, error);
  }
  return offer;
}
