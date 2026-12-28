import { auth, currentUser } from "@/lib/server/auth";
import SettingsView from "../settings-view";
import {
  deleteLinkedInDataAction,
  deleteOmentirAccountAction,
  disconnectLinkedInAccountAction,
  saveSettingsAction,
  uploadProfileImageAction,
} from "@/app/actions";
import { resolveActiveWorkspaceAccess } from "@/lib/server/active-workspace";
import { syncHostedWorkspaceBilling } from "@/lib/server/billing-sync";
import { createPageMetadata } from "@/app/seo";
import { isLocalMode } from "@/lib/runtime-mode";
import { getBackfeedMode, ownerWorkspaceForBilling } from "@/lib/server/data";
import { billingRenewsOnWhop, planRenewsOnWhop } from "@/lib/account-deletion";
import { workspaceForTeammate } from "@/lib/workspace-ownership";
import {
  getExtraSeatBilling,
  getPlanBilling,
  hasRenewingMonthlyPlan,
} from "@/lib/server/plan-cancellation";

export const metadata = createPageMetadata({
  title: "Settings - Omentir",
  description: "Manage Omentir workspace settings, notification email, sending limits, and connected accounts.",
  path: "/settings",
  noIndex: true,
});

type SessionClaimsProfile = {
  email?: string;
  image_url?: string;
  first_name?: string;
  full_name?: string;
  name?: string;
  picture?: string;
};

function googleImageUrl(user: {
  imageUrl?: string | null;
  externalAccounts?: Array<{ provider: string; imageUrl?: string | null }>;
} | null) {
  const accounts = user?.externalAccounts || [];
  const google = accounts.find(
    (account) => account.provider === "google" || account.provider === "oauth_google",
  );
  return google?.imageUrl || user?.imageUrl || "";
}

// A layout, so moving between sections keeps the view and its unsaved edits.
export default async function SettingsLayout({ children }: { children: React.ReactNode }) {
  const { userId, sessionClaims } = await auth();
  if (!userId) {
    await auth.protect();
    throw new Error("Unauthorized");
  }

  const [access, user] = await Promise.all([resolveActiveWorkspaceAccess(userId), currentUser()]);
  const teammate = access.role === "member";
  // Billing syncs match Whop purchases to the signed-in person's email, so a
  // teammate's sync runs on their own workspace, never on the owner's.
  const billedWorkspace = access.role === "owner" ? access.workspace : access.primary;
  const [ownWorkspace, planBilling, oldPlanStillRenews] = await Promise.all([
    syncHostedWorkspaceBilling(billedWorkspace),
    !isLocalMode() && planRenewsOnWhop(billedWorkspace.billing) ? getPlanBilling(userId) : null,
    // Only Whop writes a period end, so one on an AppSumo license means this
    // account had a monthly plan. Many plans never got one, so Whop is asked
    // either way, and it only counts for an answer when Whop has none.
    !isLocalMode() && billedWorkspace.billing?.provider === "appsumo"
      ? hasRenewingMonthlyPlan(userId, Boolean(billedWorkspace.billing.currentPeriodEnd))
      : false,
  ]);
  const workspace = teammate ? access.workspace : ownWorkspace;
  // Sync can replace a seat membership. Manage must open the one still billing.
  const [ownerWorkspace, seatBilling] = await Promise.all([
    ownerWorkspaceForBilling(ownWorkspace),
    !isLocalMode() && ownWorkspace.billing?.extraLinkedInSeats ? getExtraSeatBilling(userId) : null,
  ]);
  // The switch stays on when Backfeed stops itself, so the row has to say so.
  const backfeedStopped =
    workspace.settings.backfeedEnabled === true && (await getBackfeedMode(workspace.id)) === "paused";
  const profile = (sessionClaims || {}) as SessionClaimsProfile;
  const userName =
    user?.fullName ||
    user?.firstName ||
    profile.full_name ||
    profile.name ||
    profile.first_name ||
    "User";
  const userEmail =
    user?.primaryEmailAddress?.emailAddress ||
    profile.email ||
    workspace.notificationEmail ||
    "not set";
  const imageUrl =
    workspace.ownerImageUrl || googleImageUrl(user) || profile.image_url || profile.picture || "";

  return (
    <>
      <SettingsView
        workspace={teammate ? workspaceForTeammate(workspace) : workspace}
        linkedInAccounts={[]}
        user={{ name: userName, email: userEmail, imageUrl }}
        saveAction={saveSettingsAction}
        uploadImageAction={uploadProfileImageAction}
        disconnectAction={disconnectLinkedInAccountAction}
        deleteLinkedInDataAction={deleteLinkedInDataAction}
        deleteAccountAction={deleteOmentirAccountAction}
        subscriptionStillRenews={
          billingRenewsOnWhop(ownWorkspace.billing) || billingRenewsOnWhop(ownerWorkspace.billing)
        }
        teammate={teammate}
        backfeedStopped={backfeedStopped}
        accountBilling={ownWorkspace.billing}
        planBilling={planBilling}
        seatBilling={seatBilling}
        oldPlanStillRenews={oldPlanStillRenews}
        localMode={isLocalMode()}
        notificationsEnabled={
          !isLocalMode() || Boolean(process.env.POSTHOG_PROJECT_SECRET_API_KEY && process.env.EMAIL_FROM)
        }
      />
      {children}
    </>
  );
}
