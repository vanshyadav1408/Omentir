import "server-only";

import { appSumoTierLimits, appSumoTierOf } from "@/lib/appsumo-tiers";
import { isLocalMode } from "@/lib/runtime-mode";
import { billedLinkedInAccountLimit, planLimits, type PlanLimits } from "@/lib/plan-limits";
import type { Workspace } from "./types";

export type Entitlements = {
  planId: "self-hosted" | NonNullable<Workspace["billing"]>["plan"] | "solo";
  subscriptionActive: boolean;
  billingManaged: boolean;
  limits: PlanLimits;
};

const unlimited: PlanLimits = {
  linkedInAccounts: Number.POSITIVE_INFINITY,
  agents: Number.POSITIVE_INFINITY,
  campaigns: Number.POSITIVE_INFINITY,
  dailyDiscoveredLeads: Number.POSITIVE_INFINITY,
  workspaces: Number.POSITIVE_INFINITY,
};

// The billing states that count as a paid plan. Shared with the query that
// finds paying workspaces, so the two can never disagree.
export const ACTIVE_BILLING_STATUSES: NonNullable<Workspace["billing"]>["status"][] = [
  "active",
  "bypassed",
];

export function entitlementsFor(workspace: Pick<Workspace, "billing">): Entitlements {
  if (isLocalMode()) {
    return {
      planId: "self-hosted",
      subscriptionActive: true,
      billingManaged: false,
      limits: unlimited,
    };
  }
  const status = workspace.billing?.status;
  const active = Boolean(status) && ACTIVE_BILLING_STATUSES.includes(status!);
  const plan = workspace.billing?.plan || "solo";
  const limits = planLimits(plan);
  // An AppSumo license is the lifetime plan with its tier's account,
  // workspace, agent and campaign counts in place of the plan's own.
  const appSumoTier = appSumoTierOf(workspace.billing);
  const tierLimits = appSumoTier ? appSumoTierLimits(appSumoTier) : undefined;
  return {
    planId: plan,
    subscriptionActive: active,
    billingManaged: true,
    limits: {
      ...limits,
      workspaces: tierLimits?.workspaces ?? limits.workspaces,
      agents: tierLimits?.agents ?? limits.agents,
      campaigns: tierLimits?.campaigns ?? limits.campaigns,
      linkedInAccounts: billedLinkedInAccountLimit(
        plan,
        workspace.billing?.extraLinkedInSeats,
        appSumoTier,
      ),
    },
  };
}
