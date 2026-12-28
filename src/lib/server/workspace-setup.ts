import "server-only";

import { cache } from "react";
import { after } from "next/server";
import { getProductProfile, hasAnyAgent, listOwnerLinkedInAccountRows } from "./data";
import { listVerifiedLinkedInAccounts } from "./linkedin-accounts";
import { hasUsableBookingLink } from "@/lib/scheduling-link";
import type { ProductProfile, Workspace } from "./types";

export type WorkspaceSetup = {
  productProfile: ProductProfile | null;
  linkedInConnected: boolean;
  needsLinkedInReconnect: boolean;
  hasBookingLink: boolean;
  hasAgent: boolean;
  setupDone: boolean;
};

// Overview calls this on every visit. Stored connection state is enough to
// render (Leads and Messages gate the same way); the account verification that
// disconnects dead sessions runs after the response, so a dead session shows
// the reconnect prompt from the next visit instead of costing every visit that
// check.
export const getWorkspaceSetup = cache(async function getWorkspaceSetup(
  workspace: Workspace,
  viewerId?: string,
): Promise<WorkspaceSetup> {
  const workspaceId = workspace.id;
  const [productProfile, storedAccounts, hasAgent] = await Promise.all([
    getProductProfile(workspaceId),
    listOwnerLinkedInAccountRows(workspace, viewerId),
    hasAnyAgent(workspaceId),
  ]);
  // Check every row before deduplication: an older disconnected row and a
  // connected row can refer to the same account in different workspaces.
  const linkedInConnected = storedAccounts.some((account) => account.status === "connected");
  if (linkedInConnected) {
    after(() =>
      listVerifiedLinkedInAccounts(workspaceId, { viewerId }).catch((error) => {
        console.error(
          "[workspace-setup] LinkedIn verification failed:",
          error instanceof Error ? error.message : error,
        );
      }),
    );
  }
  const hasBookingLink = hasUsableBookingLink(productProfile?.schedulingLink);
  return {
    productProfile,
    linkedInConnected,
    needsLinkedInReconnect: !linkedInConnected && storedAccounts.length > 0,
    hasBookingLink,
    hasAgent,
    setupDone: linkedInConnected && hasBookingLink && hasAgent,
  };
});
