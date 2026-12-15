import { appSumoTierLimits, appSumoTierOf } from "./appsumo-tiers";
import type { WorkspaceBilling, WorkspaceInvite } from "./server/types";

// Teammates: people the owner invites into one workspace. They sign in with
// their own Omentir login. Who may join and who has to pay is decided here.

export const WORKSPACE_INVITE_DAYS = 14;

type OwnerBilling = Pick<WorkspaceBilling, "provider" | "plan" | "appsumoTier"> | undefined;

export function normalizeTeamEmail(value: unknown) {
  return String(value ?? "").trim().toLowerCase();
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isTeamEmail(value: string) {
  return value.length <= 254 && EMAIL_PATTERN.test(value);
}

/**
 * People who can sign in to the owner's workspaces, the owner included. An
 * AppSumo license sells a fixed number of seats; every other plan is open
 * because each teammate pays for a plan of their own.
 */
export function teamMemberLimit(ownerBilling: OwnerBilling) {
  const tier = appSumoTierOf(ownerBilling);
  return tier ? appSumoTierLimits(tier).teamMembers : Number.POSITIVE_INFINITY;
}

/** On an AppSumo license the seats are paid for. On any other plan they are not. */
export function teammatesNeedOwnPlan(ownerBilling: OwnerBilling) {
  return !appSumoTierOf(ownerBilling);
}

export function inviteIsOpen(
  invite: Pick<WorkspaceInvite, "status" | "expiresAt">,
  now = new Date(),
) {
  return invite.status === "pending" && Date.parse(invite.expiresAt) > now.getTime();
}

export type TeammateAccess = "ok" | "owner_plan_inactive" | "needs_own_plan";

/** Whether a teammate may open a shared workspace right now. */
export function teammateAccess(input: {
  ownerBilling: OwnerBilling;
  ownerPlanActive: boolean;
  memberPlanActive: boolean;
}): TeammateAccess {
  if (!input.ownerPlanActive) return "owner_plan_inactive";
  if (teammatesNeedOwnPlan(input.ownerBilling) && !input.memberPlanActive) return "needs_own_plan";
  return "ok";
}

/**
 * Seats in use: the owner plus each distinct address already in, or invited
 * to, any of the owner's workspaces. One person in two workspaces is one seat.
 */
export function teamSeatsUsed(emails: Iterable<string>) {
  const people = new Set<string>();
  for (const email of emails) {
    const normalized = normalizeTeamEmail(email);
    if (normalized) people.add(normalized);
  }
  return 1 + people.size;
}

/** Whether `email` fits: someone already counted always does. */
export function teamHasRoomFor(input: { limit: number; emails: Iterable<string>; email: string }) {
  const counted = [...input.emails].map(normalizeTeamEmail);
  if (counted.includes(normalizeTeamEmail(input.email))) return true;
  return teamSeatsUsed(counted) + 1 <= input.limit;
}

export function teamSeatsMessage(limit: number) {
  return `Your plan includes ${limit} team seat${limit === 1 ? "" : "s"}, and you are one of them. Remove a teammate or a pending invite first, or upgrade your AppSumo tier.`;
}
