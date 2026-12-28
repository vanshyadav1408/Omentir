import "server-only";

import { cookies } from "next/headers";
import { cache } from "react";
import { ACTIVE_WORKSPACE_COOKIE } from "@/lib/workspace-ownership";
import {
  ensureWorkspace,
  findOwnedWorkspace,
  listWorkspacesForOwner,
} from "./data";
import type { Workspace } from "./types";
import { listSharedWorkspaces, openSharedWorkspace } from "./workspace-team";
import { overlayOwnerExtraLinkedInSeats } from "@/lib/linkedin-seat-pricing";

const COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

function cookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: COOKIE_MAX_AGE,
  };
}

export async function readActiveWorkspaceCookie() {
  return (await cookies()).get(ACTIVE_WORKSPACE_COOKIE)?.value?.trim() || "";
}

export async function setActiveWorkspaceCookie(workspaceId: string) {
  (await cookies()).set(ACTIVE_WORKSPACE_COOKIE, workspaceId, cookieOptions());
}

export async function clearActiveWorkspaceCookie() {
  (await cookies()).delete(ACTIVE_WORKSPACE_COOKIE);
}

export type WorkspaceAccess = {
  workspace: Workspace;
  // "member": a teammate in a workspace someone else owns. Billing, API keys,
  // app connections and deleting stay with the owner.
  role: "owner" | "member";
  // The signed-in person's own original workspace: their own plan lives here.
  primary: Workspace;
};

// The switcher and the active workspace share the same primary read per render.
const primaryWorkspace = cache(ensureWorkspace);

export const resolveActiveWorkspaceAccess = cache(async function resolveActiveWorkspaceAccess(
  userId: string,
): Promise<WorkspaceAccess> {
  const requestedId = await readActiveWorkspaceCookie();
  const [primary, selected] = await Promise.all([
    primaryWorkspace(userId),
    requestedId && requestedId !== userId ? findOwnedWorkspace(userId, requestedId) : null,
  ]);
  const own = (workspace: Workspace): WorkspaceAccess => ({
    workspace: overlayOwnerExtraLinkedInSeats(workspace, primary),
    role: "owner",
    primary,
  });
  if (!requestedId || requestedId === primary.id) return own(primary);
  if (selected) return own(selected);

  const shared = await openSharedWorkspace(userId, requestedId, primary);
  if (shared.ok) return { workspace: shared.workspace, role: "member", primary };
  // A teammate waiting on a plan keeps the cookie, so they land in the shared
  // workspace once they pay. Anyone else was removed or never invited.
  if (shared.reason === "not_member") {
    // A page render may not change cookies and Next throws. The stale cookie is
    // harmless until the next server action or route clears it.
    await clearActiveWorkspaceCookie().catch(() => {});
  }
  return own(primary);
});

export async function resolveActiveWorkspace(userId: string): Promise<Workspace> {
  return (await resolveActiveWorkspaceAccess(userId)).workspace;
}

/**
 * The active workspace when this person owns it, else their own original one.
 * For what only an owner may touch: billing, API keys, app connections.
 */
export async function resolveOwnedActiveWorkspace(userId: string): Promise<Workspace> {
  const access = await resolveActiveWorkspaceAccess(userId);
  return access.role === "owner" ? access.workspace : access.primary;
}

export async function listOwnedWorkspaces(userId: string) {
  return listWorkspacesForOwner(userId);
}

/** Owned workspaces first, then ones this person was invited into. */
export async function listSwitchableWorkspaces(userId: string) {
  const [owned, shared] = await Promise.all([
    listWorkspacesForOwner(userId, primaryWorkspace(userId)),
    listSharedWorkspaces(userId),
  ]);
  const ownedIds = new Set(owned.map((workspace) => workspace.id));
  return {
    owned,
    shared: shared.filter((workspace) => !ownedIds.has(workspace.id)),
  };
}
