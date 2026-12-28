import type { Workspace } from "@/lib/server/types";

export const ACTIVE_WORKSPACE_COOKIE = "omentir_workspace_id";

/**
 * A workspace as a teammate's browser may have it: what the plan includes,
 * without what the owner pays, with which address, or told us at sign-up.
 */
export function workspaceForTeammate(workspace: Workspace): Workspace {
  const { billing, ...rest } = workspace;
  delete rest.onboarding;
  if (!billing) return rest;
  const { provider, plan, status, extraLinkedInSeats, appsumoTier, updatedAt } = billing;
  return { ...rest, billing: { provider, plan, status, extraLinkedInSeats, appsumoTier, updatedAt } };
}

export function workspaceBelongsToOwner(
  workspace: { id: string; ownerId?: string },
  ownerId: string,
) {
  return workspace.ownerId === ownerId || workspace.id === ownerId;
}

export function isOriginalWorkspace(
  workspace: { id: string; ownerId?: string },
  ownerId = workspace.ownerId || workspace.id,
) {
  return workspace.id === ownerId;
}

// Extra LinkedIn seats are billed on the original user-id account. Matching
// checkout metadata has to consider that id and the workspace the buyer is in.
export function ownerBillingWorkspaceIds(
  ownerId: string,
  workspaceId?: string | null,
) {
  const ids = new Set<string>();
  const owner = ownerId.trim();
  const extra = workspaceId?.trim();
  if (owner) ids.add(owner);
  if (extra) ids.add(extra);
  return [...ids];
}

// Extra workspaces are removed from the switcher. The original user-id
// workspace is emptied instead: deleting that document would make the next
// page load recreate it blank via ensureWorkspace and drop billing until a
// later Whop sync.
export function workspaceIsRemovedOnDelete(
  workspace: { id: string; ownerId?: string },
  ownerId = workspace.ownerId || workspace.id,
) {
  return !isOriginalWorkspace(workspace, ownerId);
}

export function workspaceDisplayName(workspace: { name?: string; id: string }) {
  const name = workspace.name?.trim();
  return name || "Workspace";
}
