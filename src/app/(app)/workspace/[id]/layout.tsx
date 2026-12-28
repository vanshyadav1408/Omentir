import { auth } from "@/lib/server/auth";
import {
  analyzeWebsiteAction,
  deleteWorkspaceAction,
  inviteTeammateAction,
  leaveWorkspaceAction,
  removeTeammateAction,
  revokeTeammateInviteAction,
  saveProductProfileAction,
} from "@/app/actions";
import { getProductProfile } from "@/lib/server/data";
import { resolveActiveWorkspaceAccess } from "@/lib/server/active-workspace";
import { listWorkspaceTeam, ownerTeamSeats } from "@/lib/server/workspace-team";
import { teammatesNeedOwnPlan } from "@/lib/workspace-team";
import ProductView from "@/app/(app)/my-product/product-view";
import { createPageMetadata } from "@/app/seo";

export const metadata = createPageMetadata({
  title: "Workspace - Omentir",
  description: "Edit the workspace profile Omentir uses to find buyers and generate outreach.",
  path: "/workspace",
  noIndex: true,
});

// A layout, so moving between sections keeps the view and its unsaved edits.
export default async function WorkspaceLayout({ children }: { children: React.ReactNode }) {
  const { userId } = await auth();
  if (!userId) {
    await auth.protect();
    throw new Error("Unauthorized");
  }
  const { workspace, role } = await resolveActiveWorkspaceAccess(userId);
  const [profile, team, seats] = await Promise.all([
    getProductProfile(workspace.id),
    listWorkspaceTeam(workspace.id),
    role === "owner" ? ownerTeamSeats(workspace) : null,
  ]);

  return (
    <>
      <ProductView
        profile={profile ?? undefined}
        workspace={{
          id: workspace.id,
          ownerId: workspace.ownerId,
          name: workspace.name,
          settings: workspace.settings,
        }}
        faviconUrl={workspace.faviconUrl}
        workspaceName={workspace.name}
        saveAction={saveProductProfileAction}
        analyzeAction={analyzeWebsiteAction}
        deleteAction={deleteWorkspaceAction}
        team={{
          role,
          // Usually the owner's address: it is where their lead emails go.
          ownerEmail: workspace.notificationEmail,
          members: team.members.map((member) => ({
            userId: member.userId,
            email: member.email,
            createdAt: member.createdAt,
          })),
          // The invite id is its link; only the owner may see it.
          invites:
            role === "owner"
              ? team.invites.map((invite) => ({
                  id: invite.id,
                  email: invite.email,
                  expiresAt: invite.expiresAt,
                }))
              : [],
          seats: seats && Number.isFinite(seats.limit) ? seats : undefined,
          teammatesNeedOwnPlan: teammatesNeedOwnPlan(workspace.billing),
          currentUserId: userId,
        }}
        teamActions={{
          invite: inviteTeammateAction,
          revokeInvite: revokeTeammateInviteAction,
          remove: removeTeammateAction,
          leave: leaveWorkspaceAction,
        }}
      />
      {children}
    </>
  );
}
