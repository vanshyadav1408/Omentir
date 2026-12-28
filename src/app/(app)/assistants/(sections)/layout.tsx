import { auth } from "@/lib/server/auth";
import { redirect } from "next/navigation";
import ApiKeysView from "../api-keys-view";
import { createAgentApiKeyAction, revokeAgentApiKeyAction } from "@/app/actions";
import { resolveActiveWorkspaceAccess } from "@/lib/server/active-workspace";
import CompleteSetupPrompt from "@/app/(app)/complete-setup-prompt";
import { hasActiveSubscription } from "@/lib/server/subscription";
import { planHasApiAccess } from "@/lib/plan-limits";
import { createPageMetadata } from "@/app/seo";

export const metadata = createPageMetadata({
  title: "Assistants - Omentir",
  description: "See which AI assistants are connected to Omentir, connect a new one, or disconnect one.",
  path: "/assistants",
  noIndex: true,
});

// A layout, so moving between sections keeps the view mounted.
export default async function ApiKeysLayout({ children }: { children: React.ReactNode }) {
  const { userId } = await auth();
  if (!userId) {
    await auth.protect();
    throw new Error("Unauthorized");
  }

  const { workspace, role } = await resolveActiveWorkspaceAccess(userId);
  // A token can reach every workspace of its owner, so teammates get none.
  if (role !== "owner") {
    return (
      <CompleteSetupPrompt
        message="Only the workspace owner can connect AI assistants to this workspace."
      />
    );
  }
  if (!hasActiveSubscription(workspace)) {
    redirect("/upgrade");
  }

  // Plans without API access see the page rather than a redirect: the keys
  // section renders locked behind an upgrade prompt so the feature is visible
  // instead of silently missing. createAgentApiKey still refuses on the server.
  return (
    <>
      <ApiKeysView
        agentApiKeys={[]}
        locked={!planHasApiAccess(workspace.billing?.plan)}
        createAgentApiKeyAction={createAgentApiKeyAction}
        revokeAgentApiKeyAction={revokeAgentApiKeyAction}
      />
      {children}
    </>
  );
}
