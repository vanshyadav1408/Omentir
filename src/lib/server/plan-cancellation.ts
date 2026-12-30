import "server-only";

import { formatBillingAmount } from "@/lib/billing-payments";
import { isLinkedInSeatWhopObject } from "@/lib/linkedin-seat-pricing";
import { currentUser } from "./auth";
import { verifiedUserEmails } from "./billing-sync";
import {
  canClaimCancelOffer,
  claimCancelOffer,
  getWorkspace,
  logAutomationRun,
  releaseCancelOffer,
  saveCancelOffer,
} from "./data";
import type { Workspace } from "./types";
import {
  applyWhopPromoCode,
  cancelWhopMembershipAtPeriodEnd,
  canUseWhopCancelOffer,
  discountNextSeatPayment,
  getWhopRenewal,
  listActiveWhopMembershipsByEmail,
  resumeWhopMembership,
  type WhopActiveMembership,
  type WhopRenewal,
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

async function ownMonthlyMemberships(userId: string, options?: { includeEnding?: boolean; workspace?: Workspace }) {
  const [workspace, user] = await Promise.all([options?.workspace ?? getWorkspace(userId), currentUser()]);
  const verifiedEmails = verifiedUserEmails(user);
  const payerEmail = workspace.billing?.payerEmail?.trim().toLowerCase();
  const emails = new Set([...(payerEmail ? [payerEmail] : []), ...verifiedEmails]);

  // A plan with a failed payment is still being charged, and this is the only
  // place to stop it.
  const statuses = ["past_due" as const, ...(options?.includeEnding ? (["canceling"] as const) : [])];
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
  currentPeriodEnd?: string | null;
  renewalPrice?: string;
  monthlyUsd?: number;
  discount?: { price: string; fullPrice?: string; renewsAt: string };
  cancellation: { endsAt: string | null } | null;
};

export type SeatBilling = MembershipBilling & {
  offer: CancelOffer | null;
};

function whopBillingLink(url?: string | null) {
  return url?.startsWith("https://whop.com/billing/manage/") ? url : undefined;
}

function renewalDetails(renewal: WhopRenewal) {
  if (renewal.cancel_at_period_end) return { cancellation: { endsAt: renewal.current_period_end ?? null } };
  const action = renewal.most_recent_action;
  const price = renewal.renewal_price;
  if (
    (renewal.status !== "active" && renewal.status !== "trialing") ||
    (action && action !== "renewing_on" && action !== "trial_ends_at") ||
    price === null
  ) {
    return { cancellation: null, currentPeriodEnd: null };
  }

  const currentPeriodEnd = renewal.current_period_end ?? (action ? renewal.most_recent_action_at : null) ?? null;
  const amount = Number(price?.amount);
  // A scheduled switch can change the price at the next renewal.
  let renewalPrice: string | undefined;
  if (!renewal.scheduled_variant_id && price?.currency && price.amount?.trim() && Number.isFinite(amount) && amount >= 0) {
    renewalPrice = price.currency === "usd" ? usd(amount) : formatBillingAmount(amount, price.currency);
  }
  return { cancellation: null, currentPeriodEnd, renewalPrice };
}

// Stored billing stays active until the paid period ends. Read cancellation
// and the buyer's billing link together, using the same ownership check.
export async function getPlanBilling(userId: string): Promise<MembershipBilling | null> {
  try {
    const { workspace, memberships } = await ownMonthlyMemberships(userId, { includeEnding: true });
    if (!memberships.length) return null;
    const renewing = memberships.filter((membership) => !membership.cancelAtPeriodEnd);
    if (renewing.length) {
      // No single price, date or billing link represents several simultaneous charges.
      if (renewing.length > 1) return { cancellation: null, currentPeriodEnd: null };
      const [plan] = renewing;
      const renewal = await getWhopRenewal(plan.membershipId).catch((error) => {
        console.error("[plan cancellation] Whop renewal check failed:", error instanceof Error ? error.message : error);
        return null;
      });
      // Redemption follows the account, but the price is for one invoice.
      // Older records have only the renewal date to identify it.
      const saved = workspace.billing?.cancelOffer;
      const discount = saved && Date.parse(saved.renewsAt) > Date.now() &&
        (saved.membershipId ? saved.membershipId === plan.membershipId : saved.renewsAt === renewal?.current_period_end)
        ? saved : undefined;
      return {
        manageUrl: whopBillingLink(plan.manageUrl) ?? whopBillingLink(renewal?.manage_url),
        payerEmail: plan.payerEmail,
        discount,
        ...(renewal ? renewalDetails(renewal) : { currentPeriodEnd: plan.renewsAt, cancellation: null }),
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
export async function hasRenewingMonthlyPlan(userId: string, ifUnknown = true) {
  try {
    return (await ownMonthlyMemberships(userId)).memberships.some((membership) => !membership.cancelAtPeriodEnd);
  } catch (error) {
    console.error("[plan cancellation] Whop check failed:", error instanceof Error ? error.message : error);
    // Better to show a Cancel button with nothing behind it than hide a charge.
    return ifUnknown;
  }
}

/**
 * Take back a cancellation while the paid period still runs. With two plans
 * ending, only the one that lasts longest comes back, or both would charge.
 */
export async function resumeOwnPlan(userId: string) {
  const { memberships } = await ownMonthlyMemberships(userId, { includeEnding: true });
  if (memberships.some((membership) => !membership.cancelAtPeriodEnd)) return;
  const ending = await Promise.all(
    memberships.map(async ({ membershipId }) => ({ membershipId, renewal: await getWhopRenewal(membershipId) })),
  );
  const [last] = ending.sort((a, b) =>
    (b.renewal.current_period_end ?? "").localeCompare(a.renewal.current_period_end ?? ""));
  if (!last) throw new Error("This plan has ended. Subscribe again from the Upgrade page.");
  await resumeMembership(userId, last.membershipId, "plan");
}

export async function resumeOwnExtraSeats(userId: string) {
  const seat = await ownSeatRenewal(userId);
  if (!seat || !["active", "trialing"].includes(seat.renewal.status || "")) {
    throw new Error("No active extra seats found for this account.");
  }
  if (seat.renewal.cancel_at_period_end) await resumeMembership(userId, seat.id, "extra seats");
}

async function resumeMembership(userId: string, membershipId: string, what: string) {
  await resumeWhopMembership(membershipId);
  await logAutomationRun({
    workspaceId: userId,
    kind: "webhook",
    status: "completed",
    message: `Took back the cancellation of Whop ${what} ${membershipId} from Settings.`,
  });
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

async function ownSeatRenewal(userId: string) {
  const { billing } = await getWorkspace(userId);
  const id = billing?.seatMembershipId;
  if (!id) return null;
  const renewal = await getWhopRenewal(id);
  const buyer = renewal.metadata?.workspaceId || renewal.metadata?.clerkUserId;
  if (buyer && buyer !== userId) return null;
  const saved = billing.seatCancelOffer;
  const offer = !saved && isLinkedInSeatWhopObject(renewal) &&
    renewal.product_id && renewal.variant_id && !renewal.scheduled_variant_id &&
    Date.parse(renewal.current_period_end ?? "") > Date.now()
    ? renewalOffer(renewal)
    : null;
  return { id, renewal, offer, saved: saved?.membershipId === id ? saved : undefined };
}

/** Extra seats have a separate membership, even when the plan is a lifetime purchase. */
export async function getExtraSeatBilling(userId: string): Promise<SeatBilling | null> {
  try {
    const seat = await ownSeatRenewal(userId);
    if (!seat) return null;
    const { renewal, offer, saved } = seat;
    const discount = saved && Date.parse(saved.renewsAt) > Date.now() ? saved : undefined;
    // Whop includes the promo in renewal_price while it applies. The receipt
    // can still show half price after it expires, so then use the new renewal.
    let monthlyUsd = saved?.monthlyUsd;
    if (saved && !discount && !renewal.promo_code_id && renewal.renewal_price?.currency === "usd") {
      monthlyUsd = Number(renewal.renewal_price.amount);
    }
    return {
      manageUrl: whopBillingLink(renewal.manage_url),
      payerEmail: typeof renewal.metadata?.email === "string" ? renewal.metadata.email.trim() : undefined,
      ...renewalDetails(renewal),
      offer,
      discount,
      monthlyUsd,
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

function renewalOffer(renewal: WhopRenewal): CancelOffer | null {
  const fullPrice = Number(renewal.renewal_price?.amount);
  if (
    (renewal.status !== "active" && renewal.status !== "trialing") ||
    renewal.cancel_at_period_end ||
    renewal.promo_code_id ||
    !renewal.current_period_end ||
    renewal.renewal_price?.currency !== "usd" ||
    !Number.isFinite(fullPrice) || fullPrice <= 0
  ) {
    return null;
  }
  return {
    price: usd(fullPrice / 2),
    fullPrice: usd(fullPrice),
    renewsAt: renewal.current_period_end,
  };
}

async function findCancelOffer(userId: string) {
  const code = process.env.WHOP_CANCEL_OFFER_CODE?.trim();
  if (!code) return null;
  const workspace = await getWorkspace(userId);
  if (!canClaimCancelOffer(workspace)) return null;

  const { memberships } = await ownMonthlyMemberships(userId, { workspace });
  // With two plans, a discount on one would leave the other at full price.
  if (memberships.length !== 1) return null;
  const [plan] = memberships;
  const { membershipId } = plan;
  const [renewal, eligible] = await Promise.all([getWhopRenewal(membershipId), canUseWhopCancelOffer(plan, code)]);
  const offer = eligible ? renewalOffer(renewal) : null;
  return offer ? { code, membershipId, offer } : null;
}

/** The discount to show before cancelling, or null when this login cannot take one. */
export async function getCancelOffer(userId: string): Promise<CancelOffer | null> {
  const found = await findCancelOffer(userId);
  // Another tab can take the offer while Whop loads the payment history.
  if (!found || !canClaimCancelOffer(await getWorkspace(userId))) return null;
  return found.offer;
}

export async function acceptCancelOffer(userId: string): Promise<CancelOffer> {
  const found = await findCancelOffer(userId);
  if (!found || !(await claimCancelOffer(userId, found.membershipId))) {
    throw new Error("This discount is no longer available.");
  }
  const { code, membershipId, offer } = found;
  try {
    await applyWhopPromoCode(membershipId, code);
  } catch (error) {
    // A lost response can still mean Whop applied the code. Only reopen
    // the offer when the membership confirms it has no discount.
    const renewal = await getWhopRenewal(membershipId).catch(() => null);
    if (renewal?.promo_code_id === null) await releaseCancelOffer(userId);
    throw error;
  }
  return recordCancelOffer(userId, membershipId, offer);
}

export async function acceptSeatCancelOffer(userId: string, shown: CancelOffer): Promise<CancelOffer> {
  const seat = await ownSeatRenewal(userId);
  if (
    !seat?.offer || !seat.renewal.product_id || !seat.renewal.variant_id ||
    seat.offer.price !== shown?.price || seat.offer.fullPrice !== shown.fullPrice ||
    seat.offer.renewsAt !== shown.renewsAt
  ) {
    throw new Error("This discount is no longer available.");
  }
  await discountNextSeatPayment(seat.id, seat.renewal.product_id, seat.renewal.variant_id);
  return recordCancelOffer(userId, seat.id, seat.offer, Number(seat.renewal.renewal_price?.amount));
}

async function recordCancelOffer(userId: string, membershipId: string, offer: CancelOffer, seatMonthlyUsd?: number) {
  try {
    await saveCancelOffer(userId, {
      ...offer,
      membershipId,
      usedAt: new Date().toISOString(),
    }, seatMonthlyUsd);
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
