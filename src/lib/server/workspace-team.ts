import "server-only";

import { randomBytes } from "node:crypto";
import type { CollectionReference } from "firebase-admin/firestore";
import { overlayOwnerExtraLinkedInSeats } from "@/lib/linkedin-seat-pricing";
import {
  WORKSPACE_INVITE_DAYS,
  inviteIsOpen,
  isTeamEmail,
  normalizeTeamEmail,
  teamHasRoomFor,
  teamMemberLimit,
  teamSeatsMessage,
  teamSeatsUsed,
  teammateAccess,
  type TeammateAccess,
} from "@/lib/workspace-team";
import {
  findWorkspace,
  listWorkspaceIdsSharingLinkedIn,
  markLinkedInAccountDisconnected,
  ownerWorkspaceForBilling,
} from "./data";
import { entitlementsFor } from "./entitlements";
import { getDb, nowIso } from "./firebase";
import { forgetLinkedInSession } from "./linkedin-accounts";
import type { LinkedInAccount, Workspace, WorkspaceInvite, WorkspaceMember } from "./types";

const invites = () => getDb().collection("workspaceInvites") as CollectionReference<WorkspaceInvite>;
const members = () => getDb().collection("workspaceMembers") as CollectionReference<WorkspaceMember>;

const INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/;

export function workspaceMemberId(workspaceId: string, userId: string) {
  return `${workspaceId}__${userId}`;
}

export async function findWorkspaceMembership(workspaceId: string, userId: string) {
  if (!workspaceId || !userId) return null;
  const snap = await members().doc(workspaceMemberId(workspaceId, userId)).get();
  return snap.exists ? (snap.data() as WorkspaceMember) : null;
}

export async function listMembershipsForUser(userId: string) {
  const snap = await members().where("userId", "==", userId).get();
  return snap.docs.map((doc) => doc.data());
}

/** People in this workspace and the invites still waiting on an answer. */
export async function listWorkspaceTeam(workspaceId: string) {
  const [memberSnap, inviteSnap] = await Promise.all([
    members().where("workspaceId", "==", workspaceId).get(),
    invites().where("workspaceId", "==", workspaceId).get(),
  ]);
  const now = new Date();
  return {
    members: memberSnap.docs
      .map((doc) => doc.data())
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt)),
    invites: inviteSnap.docs
      .map((doc) => doc.data())
      .filter((invite) => inviteIsOpen(invite, now))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt)),
  };
}

// Every address holding a seat across the owner's workspaces: people already
// in, and open invites.
async function ownerTeamEmails(ownerId: string) {
  const [memberSnap, inviteSnap] = await Promise.all([
    members().where("ownerId", "==", ownerId).get(),
    invites().where("ownerId", "==", ownerId).get(),
  ]);
  const now = new Date();
  return [
    ...memberSnap.docs.map((doc) => doc.data().email),
    ...inviteSnap.docs
      .map((doc) => doc.data())
      .filter((invite) => inviteIsOpen(invite, now))
      .map((invite) => invite.email),
  ];
}

/** Seats taken and the plan's cap, for the Team tab. The cap is Infinity off AppSumo. */
export async function ownerTeamSeats(workspace: Workspace) {
  const ownerId = workspace.ownerId || workspace.id;
  const owner = await ownerWorkspaceForBilling(workspace);
  return {
    used: teamSeatsUsed(await ownerTeamEmails(ownerId)),
    limit: teamMemberLimit(owner.billing),
  };
}

/**
 * Invites `email` into one workspace the caller owns. Asking again for the
 * same address renews the open invite instead of making a second one.
 */
export async function createWorkspaceInvite(input: {
  workspace: Workspace;
  invitedByUserId: string;
  email: string;
  inviterEmails: string[];
}) {
  const email = normalizeTeamEmail(input.email);
  if (!isTeamEmail(email)) throw new Error("Enter a valid email address.");
  if (input.inviterEmails.map(normalizeTeamEmail).includes(email)) {
    throw new Error("That is your own address. You already have this workspace.");
  }
  const workspaceId = input.workspace.id;
  const ownerId = input.workspace.ownerId || input.workspace.id;

  const team = await listWorkspaceTeam(workspaceId);
  if (team.members.some((member) => member.email === email)) {
    throw new Error(`${email} is already in this workspace.`);
  }

  const timestamp = nowIso();
  const expiresAt = new Date(Date.now() + WORKSPACE_INVITE_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const open = team.invites.find((invite) => invite.email === email);
  if (open) {
    await invites().doc(open.id).update({ expiresAt, updatedAt: timestamp });
    return { ...open, expiresAt, updatedAt: timestamp };
  }

  const owner = await ownerWorkspaceForBilling(input.workspace);
  const limit = teamMemberLimit(owner.billing);
  if (
    Number.isFinite(limit) &&
    !teamHasRoomFor({ limit, emails: await ownerTeamEmails(ownerId), email })
  ) {
    throw new Error(teamSeatsMessage(limit));
  }

  const invite: WorkspaceInvite = {
    id: randomBytes(24).toString("base64url"),
    workspaceId,
    ownerId,
    email,
    invitedByUserId: input.invitedByUserId,
    status: "pending",
    expiresAt,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  await invites().doc(invite.id).set(invite);
  return invite;
}

export async function findWorkspaceInvite(token: string) {
  if (!INVITE_TOKEN_PATTERN.test(token)) return null;
  const snap = await invites().doc(token).get();
  return snap.exists ? (snap.data() as WorkspaceInvite) : null;
}

export async function revokeWorkspaceInvite(workspaceId: string, inviteId: string) {
  const invite = await findWorkspaceInvite(inviteId);
  if (!invite || invite.workspaceId !== workspaceId) throw new Error("Invite not found.");
  if (invite.status !== "pending") return;
  await invites().doc(invite.id).update({ status: "revoked", updatedAt: nowIso() });
}

export type AcceptInviteResult =
  | { ok: true; workspaceId: string }
  | { ok: false; reason: "invalid" | "expired" | "wrong_email" | "owner" };

/**
 * Joins the signed-in person to the invite's workspace. Only a verified
 * address on their login proves they are the one invited: the link alone
 * can be forwarded.
 */
export async function acceptWorkspaceInvite(input: {
  token: string;
  userId: string;
  verifiedEmails: string[];
}): Promise<AcceptInviteResult> {
  if (!INVITE_TOKEN_PATTERN.test(input.token)) return { ok: false, reason: "invalid" };
  const verified = input.verifiedEmails.map(normalizeTeamEmail);
  return getDb().runTransaction(async (transaction) => {
    const inviteRef = invites().doc(input.token);
    const inviteSnap = await transaction.get(inviteRef);
    const invite = inviteSnap.exists ? (inviteSnap.data() as WorkspaceInvite) : null;
    if (!invite || invite.status === "revoked") return { ok: false, reason: "invalid" } as const;
    if (invite.status === "accepted") {
      return invite.acceptedByUserId === input.userId
        ? ({ ok: true, workspaceId: invite.workspaceId } as const)
        : ({ ok: false, reason: "invalid" } as const);
    }
    if (!inviteIsOpen(invite)) return { ok: false, reason: "expired" } as const;
    if (!verified.includes(invite.email)) return { ok: false, reason: "wrong_email" } as const;

    const workspaceSnap = await transaction.get(getDb().collection("workspaces").doc(invite.workspaceId));
    if (!workspaceSnap.exists) return { ok: false, reason: "invalid" } as const;
    const workspace = workspaceSnap.data() as Workspace;
    if ((workspace.ownerId || workspace.id) === input.userId) return { ok: false, reason: "owner" } as const;

    const memberRef = members().doc(workspaceMemberId(invite.workspaceId, input.userId));
    const memberSnap = await transaction.get(memberRef);
    const timestamp = nowIso();
    const member: WorkspaceMember = {
      id: memberRef.id,
      workspaceId: invite.workspaceId,
      ownerId: workspace.ownerId || workspace.id,
      userId: input.userId,
      email: invite.email,
      inviteId: invite.id,
      createdAt: (memberSnap.data() as WorkspaceMember | undefined)?.createdAt || timestamp,
      updatedAt: timestamp,
    };
    transaction.set(memberRef, member);
    transaction.update(inviteRef, {
      status: "accepted",
      acceptedByUserId: input.userId,
      acceptedAt: timestamp,
      updatedAt: timestamp,
    });
    return { ok: true, workspaceId: invite.workspaceId } as const;
  });
}

export type SharedWorkspaceResult =
  | { ok: true; workspace: Workspace }
  | { ok: false; reason: "not_member" | Exclude<TeammateAccess, "ok"> };

/** A workspace someone else owns, if this person is in it and may open it now. */
export async function openSharedWorkspace(
  userId: string,
  workspaceId: string,
  memberPrimary: Workspace,
): Promise<SharedWorkspaceResult> {
  const [membership, workspace] = await Promise.all([
    findWorkspaceMembership(workspaceId, userId),
    findWorkspace(workspaceId),
  ]);
  if (!membership || !workspace) return { ok: false, reason: "not_member" };
  const owner = await ownerWorkspaceForBilling(workspace);
  const shared = overlayOwnerExtraLinkedInSeats(workspace, owner);
  const access = teammateAccess({
    ownerBilling: owner.billing,
    ownerPlanActive: entitlementsFor(shared).subscriptionActive,
    memberPlanActive: entitlementsFor(memberPrimary).subscriptionActive,
  });
  return access === "ok" ? { ok: true, workspace: shared } : { ok: false, reason: access };
}

/** Workspaces this person was invited into, whether or not they can open them today. */
export async function listSharedWorkspaces(userId: string) {
  const memberships = await listMembershipsForUser(userId);
  const workspaces = await Promise.all(memberships.map((member) => findWorkspace(member.workspaceId)));
  return workspaces
    .filter((workspace): workspace is Workspace => Boolean(workspace))
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

/**
 * Disconnects the LinkedIn accounts `userId` connected under someone else's
 * workspaces, so the owner cannot keep sending as a person who left. With
 * `ownerId`, only that owner's workspaces. Rows go disconnected before any
 * session is forgotten, so the shared-session check only counts other logins.
 */
export async function disconnectLinkedInConnectedBy(userId: string, ownerId?: string) {
  const snap = await getDb()
    .collection("linkedinAccounts")
    .where("connectedByUserId", "==", userId)
    .get();
  let rows = snap.docs.map((doc) => doc.data() as LinkedInAccount);
  if (ownerId) {
    const ownerWorkspaceIds = new Set(await listWorkspaceIdsSharingLinkedIn(ownerId));
    rows = rows.filter((row) => ownerWorkspaceIds.has(row.workspaceId));
  }
  const elsewhere: LinkedInAccount[] = [];
  for (const row of rows) {
    if (row.status !== "connected") continue;
    const workspace = await findWorkspace(row.workspaceId);
    // Their own workspaces are not someone else's to keep.
    if (!workspace || (workspace.ownerId || workspace.id) === userId) continue;
    elsewhere.push(row);
  }
  for (const row of elsewhere) {
    await markLinkedInAccountDisconnected(row.workspaceId, row.id);
  }
  const forgotten = new Set<string>();
  for (const row of elsewhere) {
    if (!row.accountId || forgotten.has(row.accountId)) continue;
    await forgetLinkedInSession(row);
    forgotten.add(row.accountId);
  }
  return elsewhere.length;
}

/**
 * Takes a teammate out of one workspace. Their LinkedIn is disconnected only
 * once they are in none of that owner's workspaces, since the owner's
 * workspaces share LinkedIn accounts.
 */
export async function removeWorkspaceMember(workspaceId: string, userId: string) {
  const membership = await findWorkspaceMembership(workspaceId, userId);
  if (!membership) throw new Error("This person is not in the workspace.");
  await members().doc(membership.id).delete();
  const stillIn = (await listMembershipsForUser(userId)).some(
    (member) => member.ownerId === membership.ownerId,
  );
  if (!stillIn) await disconnectLinkedInConnectedBy(userId, membership.ownerId);
}

/** Account deletion: leaves every workspace this person was invited into. */
export async function removeAllMembershipsForUser(userId: string) {
  for (const membership of await listMembershipsForUser(userId)) {
    await members().doc(membership.id).delete();
  }
  await disconnectLinkedInConnectedBy(userId);
}
