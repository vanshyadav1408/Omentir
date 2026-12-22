import "server-only";

import { currentUser } from "./auth";
import { verifiedUserEmails } from "./billing-sync";
import { getWorkspace, logAutomationRun } from "./data";
import {
  cancelWhopMembershipAtPeriodEnd,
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

/**
 * Stop this login's own monthly plan from renewing, without sending them to
 * Whop. Throws when no plan could be proven theirs, so the caller can offer
 * Whop instead of claiming a cancellation that did not happen.
 */
export async function cancelOwnPlan(userId: string) {
  const [workspace, user] = await Promise.all([getWorkspace(userId), currentUser()]);
  const verifiedEmails = verifiedUserEmails(user);
  const payerEmail = workspace.billing?.payerEmail?.trim().toLowerCase();
  const emails = new Set([...(payerEmail ? [payerEmail] : []), ...verifiedEmails]);

  // Someone who cancelled and bought again can hold two plans at once. Stop
  // all of them, or the one left out keeps charging.
  const membershipIds = new Set<string>();
  for (const email of emails) {
    for (const membership of await listActiveWhopMembershipsByEmail(email)) {
      if (membership.plan === "lifetime" || !ownsMembership(membership, userId, verifiedEmails)) continue;
      membershipIds.add(membership.membershipId);
    }
  }
  if (!membershipIds.size) throw new Error("No active monthly plan found for this account.");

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
