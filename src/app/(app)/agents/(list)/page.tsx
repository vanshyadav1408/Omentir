import { auth } from "@/lib/server/auth";
import { listAgents } from "@/lib/server/data";
import { resolveActiveWorkspace } from "@/lib/server/active-workspace";
import { hasActiveSubscription } from "@/lib/server/subscription";
import { isAtPlanLimit } from "@/lib/agent-limit";
import { serializablePlanLimit } from "@/lib/plan-limits";
import { entitlementsFor } from "@/lib/server/entitlements";
import CompleteSetupPrompt from "@/app/(app)/complete-setup-prompt";
import AgentsView from "../agents-view";
import { createPageMetadata } from "@/app/seo";

export const metadata = createPageMetadata({
  title: "AI Agents - Omentir",
  description: "Manage Omentir AI agents for lead discovery and personalized outreach.",
  path: "/agents",
  noIndex: true,
});

export const dynamic = "force-dynamic";
export const revalidate = 0;

export default async function AgentsPage() {
  const { userId } = await auth();
  if (!userId) {
    await auth.protect();
    throw new Error("Unauthorized");
  }

  const workspace = await resolveActiveWorkspace(userId);
  // One read answers both the setup gate and the plan-limit count.
  const agents = await listAgents(workspace.id);
  if (!agents.length) {
    return (
      <CompleteSetupPrompt
        icon="smart_toy"
        message="Finish the 4 steps on Overview, then start an AI agent."
      />
    );
  }

  const agentLimit = entitlementsFor(workspace).limits.agents;
  const subscriptionActive = hasActiveSubscription(workspace);

  return (
    <AgentsView
      // The client read is refused without a plan, so these are the only agents
      // an unpaid workspace gets to see, each marked as stopped.
      agents={subscriptionActive ? [] : agents}
      groups={[]}
      agentLimit={serializablePlanLimit(agentLimit)}
      atAgentLimit={isAtPlanLimit(agents.length, agentLimit)}
      subscriptionActive={subscriptionActive}
    />
  );
}
