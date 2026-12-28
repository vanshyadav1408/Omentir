import "server-only";

import type { AgentSendKind, AgentStatusFacts } from "@/lib/agent-status";
import { getAutomationSafetyMode, isWorkspaceAutomationPaused } from "./automation-safety";
import { findNextScheduledStepIndex } from "./campaign-sequence";
import { getInviteCooldown, getLinkedInAccountForWorkspace, listAgents, listCampaigns, listLeads, listLinkedInAccounts } from "./data";
import { getDb } from "./firebase";
import type { Agent, Campaign, CampaignEnrollment, LinkedInAccount, Workspace } from "./types";

// Enrollments overdue by more than this are left out of "next send". They are
// either stuck or parked with a stale time, and an old timestamp would read as
// "going out now" forever.
const OVERDUE_LOOKBACK_MS = 3 * 24 * 60 * 60 * 1000;
// Finished rows, and rows that wait for an accepted invite, keep a nextActionAt
// that is no send. Up to a page of them used to hide the sends behind them.
const SENDING_STATUSES: CampaignEnrollment["status"][] = ["queued", "connected", "message_sent", "reply_received", "error"];
// Deep enough to get past rows whose sequence has no step left.
const NEXT_SEND_PAGE = 60;

async function nextCampaignSend(
  workspaceId: string,
  campaign: Campaign,
  aiFollowUp: boolean,
): Promise<AgentStatusFacts["nextSend"]> {
  const cutoff = new Date(Date.now() - OVERDUE_LOOKBACK_MS).toISOString();
  const rows = getDb()
    .collection("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .where("campaignId", "==", campaign.id)
    .where("nextActionAt", ">=", cutoff)
    .orderBy("nextActionAt")
    .limit(NEXT_SEND_PAGE);
  // Served by the (workspaceId, campaignId, status, nextActionAt) index. It may
  // still be building after a deploy, and the agent page waits for this answer.
  const snap = await rows.where("status", "in", SENDING_STATUSES).get().catch((error) => {
    console.warn("[agent-status] next send lookup failed; reading finished rows too:", error);
    return rows.get();
  });
  for (const doc of snap.docs) {
    const enrollment = doc.data() as CampaignEnrollment;
    // Parked for another agent of the same group, which is paused.
    if (enrollment.pausedDeferredAt) continue;
    const kind = sendKind(enrollment, campaign, aiFollowUp);
    if (kind) return { kind, at: enrollment.nextActionAt };
  }
  return undefined;
}

// What the enrollment will send when its time comes, or null when its time is
// not a send: a finished sequence, a follow-up still waiting on LinkedIn to
// accept the invite (its nextActionAt is the give-up date, not a send), or one
// that AI would write while AI follow-up is off in Settings.
function sendKind(enrollment: CampaignEnrollment, campaign: Campaign, aiFollowUp: boolean): AgentSendKind | null {
  if (enrollment.status === "reply_received") return "reply";
  if (!SENDING_STATUSES.includes(enrollment.status)) return null;
  const stepIndex = findNextScheduledStepIndex(campaign.steps, enrollment.currentStepIndex);
  const step = stepIndex === -1 ? undefined : campaign.steps[stepIndex];
  if (step?.type === "connect") return "invite";
  if (step?.type !== "message") return null;
  const isFirst = !campaign.steps.slice(0, stepIndex).some((earlier) => earlier.type === "message");
  const isWritten = step.messageTemplate?.trim() || enrollment.messageEdits?.[step.id];
  return aiFollowUp || isFirst || isWritten ? "message" : null;
}

async function countAwaitingAcceptance(workspaceId: string, campaignId: string) {
  const snap = await getDb()
    .collection("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .where("campaignId", "==", campaignId)
    .where("status", "==", "connection_sent")
    .count()
    .get();
  return snap.data().count;
}

// Same answer as getLinkedInAccountForWorkspace(..., { fallbackToDefault: true }).
// A connected campaign account is answered from the list already read; only a
// disconnected one needs the lookup, which decides whether another connected
// row is the same person or the campaign waits for its own seat.
export async function sendingAccount(workspaceId: string, connected: LinkedInAccount[], linkedInAccountId?: string) {
  if (!linkedInAccountId) return connected[0] ?? null;
  const match = connected.find((account) => account.id === linkedInAccountId);
  if (match) return match;
  const fallback = await getLinkedInAccountForWorkspace(workspaceId, linkedInAccountId, { fallbackToDefault: true });
  return connected.find((account) => account.accountId === fallback?.accountId) ?? null;
}

async function campaignFacts(
  { id: workspaceId, settings }: Workspace,
  campaign: Campaign,
  connected: LinkedInAccount[],
) {
  const account = await sendingAccount(workspaceId, connected, campaign.linkedInAccountId);
  const [inviteLimitUntil, nextSend, awaitingAcceptance] = await Promise.all([
    account ? getInviteCooldown(workspaceId, account.id) : null,
    campaign.status === "active"
      ? nextCampaignSend(workspaceId, campaign, settings.aiFollowUpEnabled !== false)
      : undefined,
    campaign.status === "active" ? countAwaitingAcceptance(workspaceId, campaign.id) : 0,
  ]);
  return {
    accountConnected: Boolean(account),
    inviteLimitUntil: inviteLimitUntil || undefined,
    nextSend,
    awaitingAcceptance,
    // Only asked when nothing is on its way out, which is when it is shown.
    hasLeads: Boolean(nextSend || awaitingAcceptance) || (await listLeads(workspaceId, campaign.groupId, 1)).length > 0,
  };
}

export function agentAutomationState(workspaceId: string) {
  const mode = getAutomationSafetyMode();
  const automationMode: AgentStatusFacts["automationMode"] = mode.disabled ? "disabled" : mode.dryRun ? "dry-run" : undefined;
  return {
    automationPaused: Boolean(automationMode) || isWorkspaceAutomationPaused(mode, workspaceId),
    automationMode,
  };
}

// The detail page already has the agent and needs the same accounts for its sender list.
export async function loadAgentStatusFacts(
  workspace: Workspace,
  agent?: Agent,
  accounts = listLinkedInAccounts(workspace),
): Promise<Record<string, AgentStatusFacts>> {
  const workspaceId = workspace.id;
  const [agents, campaigns, connected] = await Promise.all([
    agent ? [agent] : listAgents(workspaceId),
    listCampaigns(workspaceId),
    accounts,
  ]);
  const automation = agentAutomationState(workspaceId);

  // Several agents can share a group, so each campaign is read once.
  const campaignForGroup = new Map<string, Campaign>();
  for (const campaign of campaigns) {
    const current = campaignForGroup.get(campaign.groupId);
    // Prefer the campaign that is actually sending when a group has several.
    if (!current || (current.status !== "active" && campaign.status === "active")) {
      campaignForGroup.set(campaign.groupId, campaign);
    }
  }
  const usedCampaigns = [
    ...new Set(
      agents
        .map((agent) => campaignForGroup.get(agent.targetGroupId))
        .filter((campaign): campaign is Campaign => Boolean(campaign)),
    ),
  ];
  const factsByCampaign = new Map(
    await Promise.all(
      usedCampaigns.map(
        async (campaign) =>
          [campaign.id, await campaignFacts(workspace, campaign, connected)] as const,
      ),
    ),
  );

  // Agents with no campaign still need an account: discovery refuses to run
  // without a connected LinkedIn account.
  const agentAccountConnected = new Map(
    await Promise.all(
      agents
        .filter((agent) => {
          const campaign = campaignForGroup.get(agent.targetGroupId);
          return !campaign || !factsByCampaign.has(campaign.id);
        })
        .map(async (agent) =>
          [agent.id, Boolean(await sendingAccount(workspaceId, connected, agent.linkedInAccountId))] as const,
        ),
    ),
  );

  return Object.fromEntries(
    agents.map((agent) => {
      const campaign = campaignForGroup.get(agent.targetGroupId);
      const facts = campaign ? factsByCampaign.get(campaign.id) : undefined;
      const status: AgentStatusFacts = {
        agentStatus: agent.status,
        leadsOnly: Boolean(agent.leadsOnly),
        findsLeads: agent.mode !== "outreach",
        nextRunAt: agent.nextRunAt,
        searchProblem: agent.searchProblem,
        deadLinks: agent.deadLinks,
        hasLeads: facts?.hasLeads,
        accountConnected: facts?.accountConnected ?? agentAccountConnected.get(agent.id) ?? false,
        ...automation,
        outreachOff: workspace.settings.outreachPaused === true,
        campaignStatus: campaign?.status,
        inviteLimitUntil: facts?.inviteLimitUntil,
        nextSend: facts?.nextSend,
        awaitingAcceptance: facts?.awaitingAcceptance ?? 0,
      };
      return [agent.id, status];
    }),
  );
}
