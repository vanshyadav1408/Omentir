import "server-only";

import {
  buildActionTimeline,
  type ActionTimelineItem,
  type TimelineMessagePreview,
} from "./action-timeline";
import { enrollmentSenderId } from "../sender-rotation";
import { findNextScheduledStepIndex } from "./campaign-sequence";
import {
  canSendCampaignMessage,
  currentMessageDraft,
  hasInviteResendBlockedError,
  renderTemplate,
  writtenSequenceMessage,
  abVariantFor,
} from "./outreach-rules";
import {
  findWorkspace,
  isSourcedByLeadsOnlyAgent,
  listAgents,
  listAgentLeads,
  listCampaignEnrollments,
  listCampaigns,
  listEnrollmentsForLeads,
  getLeadsByIds,
  getOutreachConversationFactsByLeadIds,
  listGroups,
  listLeadEnrollments,
  getCampaign,
  getCampaignEnrollment,
  getLinkedInAccountForWorkspace,
  updateEnrollment,
  type OutreachConversationFacts,
} from "./data";
import {
  enrollmentIsTerminalForSequence,
  USER_STOPPED_OUTREACH_ERROR,
} from "./reply-automation-policy";
import {
  combinedOutreachStage,
  STAGE_CONTACTED,
  STAGE_MESSAGED,
  STAGE_REPLIED,
} from "@/lib/outreach-stage";
import { LOST_SEND_TEXT } from "@/lib/run-now-result";
import type { Campaign, CampaignEnrollment, Lead } from "./types";

export type ScheduledAction = {
  id: string;
  at: string;
  kind: "connection" | "message";
  title: string;
  message: string;
  method: string;
  campaign?: string;
  agent?: string;
  group?: string;
  groupId?: string;
  canRunNow: boolean;
  isReply?: boolean;
  // Set when "Next up" is a sequence message the user can rewrite before it
  // sends: its step and the text to start from ("" when AI drafts at send).
  editableMessage?: { stepId: string; body: string };
  blockedReason?: string;
  // True when the step is a message the connection has not been accepted for.
  // `at` is meaningless then: the automation parks the enrollment on the
  // give-up date and the acceptance webhook is what actually wakes it.
  awaitingConnection: boolean;
  // True while the agent is paused or outreach is off. `at` is meaningless then
  // too. Only one lead's own panel has such rows.
  held?: boolean;
  timeline: ActionTimelineItem[];
  lead?: {
    id: string;
    name: string;
    title: string;
    company: string;
    location: string;
    avatarUrl?: string;
    fitScore: number;
  };
};

type ActionFilters = { campaignId?: string; agentId?: string; leadId?: string };

// With AI follow-up off in Settings, the sequence ends where AI would write a
// message after the first one (runEnrollment does the same).
function untilAiFollowUp(campaign: Campaign, enrollment: CampaignEnrollment, lead: Lead) {
  const first = campaign.steps.findIndex((step) => step.type === "message");
  const end = campaign.steps.findIndex(
    (step, index) =>
      step.type === "message" &&
      index > first &&
      index >= enrollment.currentStepIndex &&
      !writtenSequenceMessage(step, lead, enrollment.messageEdits, abVariantFor(enrollment.id)),
  );
  return end === -1 ? campaign : { ...campaign, steps: campaign.steps.slice(0, end) };
}

function heldText(outreachOff?: boolean) {
  return outreachOff
    ? "Outreach is off in Settings. It continues when you turn it on."
    : "The agent is paused. Outreach continues when you resume it.";
}

async function readSettings(workspaceId: string) {
  return (await findWorkspace(workspaceId))?.settings;
}

// The answer to the last send never came, so the scheduler asks LinkedIn before
// it sends again. A claim this old without an error is a server that stopped in
// the middle of the send.
function answerWasLost({ pendingAction, lastError }: CampaignEnrollment) {
  return (
    lastError?.startsWith("Unconfirmed provider send") ||
    (pendingAction && Date.now() - Date.parse(pendingAction.startedAt) > 15 * 60_000)
  );
}

// The error the next try is about. A step that failed is tried again within a day,
// so a row due later than that has had an ordinary place in the queue since.
function openError({ lastError, nextActionAt, updatedAt }: CampaignEnrollment) {
  const triedAgain = Date.parse(nextActionAt) - Date.parse(updatedAt) <= 24 * 60 * 60_000;
  return triedAgain ? lastError : undefined;
}

// How many steps went out or were passed. A Stop or a reply that lands while a
// step is on its way leaves the row at that step, and so did the last AI message
// of a sequence until December 2026.
function stepsBehind(campaign: Campaign, enrollment: CampaignEnrollment, facts?: OutreachConversationFacts) {
  const index = Math.min(enrollment.currentStepIndex, campaign.steps.length);
  const type = campaign.steps[index]?.type;
  const messages = campaign.steps.slice(0, index + 1).filter((step) => step.type === "message").length;
  const sentMessages = facts?.sequenceOutboundAts.filter((at) => at >= enrollment.createdAt).length ?? 0;
  const wentOut = type === "connect" ? enrollment.connectionSentAt : type === "message" && sentMessages >= messages;
  return wentOut ? index + 1 : index;
}

export async function listScheduledActions(workspaceId: string, filters: ActionFilters = {}) {
  return (await loadScheduledActionData(workspaceId, filters)).actions;
}

// The agent overview also needs leads and enrollments with no pending action.
// Return the rows already read for the queue before filtering out finished work.
export async function loadScheduledActionData(
  workspaceId: string,
  filters: ActionFilters = {},
  settingsRead = readSettings(workspaceId),
) {
  // One lead (the /leads panel) reads only its own docs, all in parallel. The
  // workspace-wide path reads every enrolled lead and took 14-60s on big
  // workspaces, which is what left /leads stuck on "Loading outreach".
  const leadId = filters.leadId;
  // One agent (/agents/[id]) starts from the leads it sourced and reads only
  // their enrollments. Filtering the workspace-wide path down instead took 26s
  // on a 6k-enrollment workspace to show an agent's 3 actions.
  const agentLeads = !leadId && filters.agentId
    ? listAgentLeads(workspaceId, filters.agentId)
    : undefined;
  const [campaigns, enrollments, agents, groups, scopedLeads, leadFacts, settings] = await Promise.all([
    listCampaigns(workspaceId),
    leadId
      ? listLeadEnrollments(workspaceId, leadId)
      : agentLeads
        ? agentLeads.then((leads) => listEnrollmentsForLeads(workspaceId, leads.map((lead) => lead.id)))
        : listCampaignEnrollments(workspaceId),
    listAgents(workspaceId),
    listGroups(workspaceId),
    leadId ? getLeadsByIds(workspaceId, [leadId]) : agentLeads,
    leadId ? getOutreachConversationFactsByLeadIds(workspaceId, [leadId]) : undefined,
    settingsRead,
  ]);
  // Only enrolled leads can produce an action, and there are at most as many of
  // them as there are enrollments. Scanning the whole leads collection here used
  // to pull 500 full documents and push this call past Firestore's 60s deadline.
  const leads = scopedLeads ?? await getLeadsByIds(
    workspaceId,
    enrollments.map((enrollment) => enrollment.leadId),
  );
  const campaignsById = new Map(campaigns.map((campaign) => [campaign.id, campaign]));
  const leadsById = new Map(leads.map((lead) => [lead.id, lead]));
  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
  const groupsById = new Map(groups.map((group) => [group.id, group]));

  // Only enrollments that already sent a message have a send time to look up,
  // and this page auto-refreshes every minute - reading a conversation for
  // every enrolled lead would double the page's Firestore reads for nothing.
  const conversationLeadIds = enrollments.flatMap((enrollment) => {
    const campaign = campaignsById.get(enrollment.campaignId);
    if (!campaign) return [];
    if (enrollment.status === "reply_received") return [enrollment.leadId];
    const stepIndex = findNextScheduledStepIndex(campaign.steps, enrollment.currentStepIndex);
    const doneSteps = stepIndex === -1 ? campaign.steps : campaign.steps.slice(0, stepIndex);
    return doneSteps.some((step) => step.type === "message") ? [enrollment.leadId] : [];
  });
  const conversationFacts = leadFacts ?? await getOutreachConversationFactsByLeadIds(
    workspaceId,
    conversationLeadIds,
  );

  const outreach = enrollments.flatMap((enrollment): ScheduledAction[] => {
    if (enrollmentIsTerminalForSequence(enrollment.status)) return [];
    if (filters.campaignId && enrollment.campaignId !== filters.campaignId) return [];
    const saved = campaignsById.get(enrollment.campaignId);
    const lead = leadsById.get(enrollment.leadId);
    if (!saved || saved.status !== "active" || !lead) return [];
    // Outreach that is off, or an agent that is paused, sends nothing at the
    // time its rows carry. The panel of one lead still needs the row: the owner
    // stops the person or rewrites a message there.
    const agent = lead.sourceAgentId ? agentsById.get(lead.sourceAgentId) : undefined;
    const held = settings?.outreachPaused === true || agent?.status === "paused";
    if (held && !leadId) return [];
    const campaign =
      settings?.aiFollowUpEnabled === false ? untilAiFollowUp(saved, enrollment, lead) : saved;
    // A stored reply must hide the next canned step even if the enrollment
    // has not been armed yet. Showing that step is how /leads stayed stale.
    if (lead.outreachStatus === "replied" && enrollment.status !== "reply_received") return [];
    if (filters.agentId && lead.sourceAgentId !== filters.agentId) return [];
    // Leads-only agents must not surface connect/message rows: automation will
    // stop those enrollments, and the Actions UI should match that contract.
    if (isSourcedByLeadsOnlyAgent(lead, agents)) return [];
    const facts = conversationFacts.get(lead.id);
    const isReply = enrollment.status === "reply_received";
    const stepIndex = findNextScheduledStepIndex(
      campaign.steps,
      isReply ? stepsBehind(campaign, enrollment, facts) : enrollment.currentStepIndex,
    );
    const step = stepIndex === -1 ? undefined : campaign.steps[stepIndex];
    if (!isReply && (!step || step.type === "wait")) return [];
    const group = groupsById.get(campaign.groupId);
    const isConnection = !isReply && step?.type === "connect";
    const connectionAccepted = canSendCampaignMessage(enrollment, lead);
    const awaitingConnection = !isReply && !isConnection && !connectionAccepted;
    const canRunNow = !enrollment.pendingAction && !held;
    const template =
      step?.type === "connect"
        ? step.noteTemplate
        : step?.type === "message"
          ? step.messageTemplate
          : undefined;
    const rendered = template?.trim() ? renderTemplate(template, lead) : null;
    // AI messages are pre-drafted the moment the connection is accepted (see
    // draftUpcomingMessagePreview in automation.ts) so the user can read the
    // exact outgoing text here before it is sent.
    const draft = currentMessageDraft(campaign, enrollment, enrollmentSenderId(campaign, enrollment));
    const storedDraft = draft?.stepIndex === stepIndex ? draft.body : undefined;
    // What each unsent message step will say, in the order the send path picks:
    // the user's own text, then a cleanly rendered template, then the AI draft.
    const messagePreviews = Object.fromEntries(
      campaign.steps.flatMap((candidate, index): [string, TimelineMessagePreview][] => {
        if (candidate.type !== "message") return [];
        const written = writtenSequenceMessage(
          candidate,
          lead,
          enrollment.messageEdits,
          abVariantFor(enrollment.id),
        );
        if (written) {
          return [[candidate.id, { message: written.text, ...(written.edited ? { edited: true } : {}) }]];
        }
        return [[candidate.id, draft?.stepIndex === index && draft.body.trim() ? { message: draft.body } : {}]];
      }),
    );
    const upcomingMessage = step?.type === "message" ? messagePreviews[step.id]?.message : undefined;
    // A manual note shows when its template renders cleanly. An AI note is
    // written at send time, so there is no text to show yet.
    const message = isReply
      ? facts?.lastInboundBody ||
        storedDraft ||
        "AI-personalized reply will be generated at send time."
      : isConnection
        ? step?.type === "connect" && step.aiNote
          ? "AI-written note will be generated at send time."
          : step?.type === "connect" && step.includeNote && rendered?.natural && rendered.text
          ? rendered.text
          : "No note. LinkedIn connection request only."
        : upcomingMessage || "AI-personalized message will be generated at send time.";
    const editStepId =
      !isReply && step?.type === "message" && !enrollment.pendingAction ? step.id : undefined;
    const timeline = buildActionTimeline({
      steps: campaign.steps,
      stepIndex: stepIndex === -1 ? campaign.steps.length : stepIndex,
      scheduledAt: enrollment.nextActionAt,
      connectionSentAt: enrollment.connectionSentAt,
      sentMessageAts: facts?.sequenceOutboundAts,
      connectionAccepted,
      sequenceStopped: isReply,
      repliedAt: facts?.lastInboundAt,
      messages: messagePreviews,
    });

    return [{
      id: enrollment.id,
      at: enrollment.nextActionAt,
      kind: isConnection ? "connection" : "message",
      title: isReply
        ? "Reply to their message"
        : isConnection
          ? "Send connection request"
          : "Send LinkedIn message",
      message,
      method: isConnection ? "LinkedIn connection request" : "LinkedIn message",
      canRunNow,
      isReply,
      ...(editStepId ? { editableMessage: { stepId: editStepId, body: upcomingMessage || "" } } : {}),
      awaitingConnection,
      ...(held ? { held } : {}),
      blockedReason: held
        ? heldText(settings?.outreachPaused)
        : answerWasLost(enrollment) ? LOST_SEND_TEXT : enrollment.pendingAction
        ? "This action is already being processed."
        : awaitingConnection
          ? "The connection must be accepted before this message can be sent."
          : isConnection && enrollment.inviteCooldownParkedAt
            ? "LinkedIn turned down several recent connection requests from this account, so Omentir paused invites to protect it. Sending resumes at the scheduled time."
          : hasInviteResendBlockedError(enrollment.lastError)
            ? "LinkedIn says this person was invited recently. Omentir will wait through LinkedIn's cooldown before trying again."
            : openError(enrollment)
              ? `The last attempt failed and will retry at the scheduled time: ${enrollment.lastError}`
              : undefined,
      timeline: held
        ? timeline.map((item) => item.status === "completed" ? item : { ...item, at: undefined, estimated: undefined })
        : timeline,
      campaign: campaign.name,
      agent: agent?.name,
      group: group?.name,
      groupId: campaign.groupId,
      lead: {
        id: lead.id,
        name: lead.name,
        title: lead.title,
        company: lead.company,
        location: lead.location,
        avatarUrl: lead.avatarUrl,
        fitScore: lead.fitScore || 0,
      },
    }];
  });

  return {
    actions: outreach.sort((a, b) => a.at.localeCompare(b.at)),
    conversationFacts,
    leads,
    enrollments,
    campaigns,
  };
}

// Saves the message the user wrote for one unsent sequence step of this lead.
// The send path sends it verbatim in place of the template or AI draft. An
// empty body removes it, handing the step back to the template or AI.
export async function saveScheduledMessageEdit(
  workspaceId: string,
  enrollmentId: string,
  stepId: string,
  body: string,
  viewerId?: string,
) {
  const enrollment = await getCampaignEnrollment(workspaceId, enrollmentId);
  if (
    !enrollment ||
    enrollmentIsTerminalForSequence(enrollment.status) ||
    enrollment.status === "reply_received"
  ) {
    throw new Error("This message can no longer be edited.");
  }
  const campaign = await getCampaign(workspaceId, enrollment.campaignId);
  const stepIndex = campaign ? campaign.steps.findIndex((step) => step.id === stepId) : -1;
  if (!campaign || campaign.steps[stepIndex]?.type !== "message") {
    throw new Error("This message is no longer part of the sequence.");
  }
  if (
    stepIndex < enrollment.currentStepIndex ||
    enrollment.pendingAction?.stepIndex === stepIndex
  ) {
    throw new Error("This message has already been sent.");
  }
  if (viewerId && !(await getLinkedInAccountForWorkspace(
    workspaceId, enrollmentSenderId(campaign, enrollment), { viewerId, fallbackToDefault: true },
  ))) {
    throw new Error("This sender is unavailable in this workspace.");
  }
  const messageEdits = { ...enrollment.messageEdits };
  if (body) messageEdits[stepId] = body;
  else delete messageEdits[stepId];
  await updateEnrollment(workspaceId, enrollment.id, { messageEdits });
}

// What /leads shows for a lead with nothing queued: how far outreach got, why
// it is not moving, and the steps that did or did not go out.

export type LeadOutreachSummary = {
  detail: string;
  // 0 not contacted, 1 invited, 2 accepted, 3 messaged, 4 replied.
  stage: number;
  timeline: ActionTimelineItem[];
};

export async function getLeadOutreachSummary(
  workspaceId: string,
  leadId: string,
  settingsRead = readSettings(workspaceId),
): Promise<LeadOutreachSummary | null> {
  const [[lead], enrollments, campaigns, agents, conversationFacts, settings] = await Promise.all([
    getLeadsByIds(workspaceId, [leadId]),
    listLeadEnrollments(workspaceId, leadId),
    listCampaigns(workspaceId),
    listAgents(workspaceId),
    getOutreachConversationFactsByLeadIds(workspaceId, [leadId]),
    settingsRead,
  ]);
  if (!lead) return null;
  const outreachOff = settings?.outreachPaused === true;
  const campaignsById = new Map(campaigns.map((campaign) => [campaign.id, campaign]));
  const enrollment = enrollments
    .filter((item) => campaignsById.has(item.campaignId))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  const campaign = enrollment ? campaignsById.get(enrollment.campaignId) : undefined;
  const facts = conversationFacts.get(leadId);

  // Both stored statuses get written back down, so the steps that provably went
  // out set the floor: a sent invite is contact, a sent message is messaged.
  const doneSteps = campaign && enrollment
    ? campaign.steps.slice(0, stepsBehind(campaign, enrollment, facts))
    : [];
  const stage = Math.max(
    combinedOutreachStage(undefined, lead.outreachStatus),
    ...enrollments.map((item) => combinedOutreachStage(item.status)),
    enrollments.some((item) => item.connectionSentAt) ? STAGE_CONTACTED : 0,
    facts?.sequenceOutboundAts.length && doneSteps.some((step) => step.type === "message")
      ? STAGE_MESSAGED
      : 0,
  );
  const paused = Boolean(
    enrollment &&
      !enrollmentIsTerminalForSequence(enrollment.status) &&
      (outreachOff ||
        campaign?.status !== "active" ||
        enrollment.pausedDeferredAt ||
        agents.some((agent) => agent.id === lead.sourceAgentId && agent.status === "paused")),
  );
  const replied = stage >= STAGE_REPLIED;

  const summary = ((): Pick<LeadOutreachSummary, "detail"> => {
    if (replied) {
      return { detail: "They replied. Continue the conversation in Messages." };
    }
    if (lead.outreachStatus === "declined") {
      return { detail: "They declined the connection request." };
    }
    if (enrollment?.lastError === USER_STOPPED_OUTREACH_ERROR || lead.outreachStatus === "stopped") {
      return { detail: "You stopped outreach for this person." };
    }
    if (isSourcedByLeadsOnlyAgent(lead, agents)) {
      return { detail: "A leads-only agent found this person, so Omentir will not contact them." };
    }
    if (!enrollment) {
      return {
        detail: stage === 0 ? "Not in an outreach sequence yet." : "Nothing is scheduled for this person.",
      };
    }
    if (paused) return { detail: heldText(outreachOff) };
    if (enrollment.status === "error") {
      return { detail: enrollment.lastError || "The last attempt failed." };
    }
    if (enrollment.lastError) {
      return { detail: enrollment.lastError };
    }
    if (stage === 1) {
      return { detail: "They have not accepted the connection request, so no follow-up will go out." };
    }
    return { detail: "The sequence ended with no reply yet. Nothing else is scheduled." };
  })();

  if (!enrollment || !campaign) return { ...summary, stage, timeline: [] };

  const pausedNote = outreachOff ? "Waits for outreach to be turned on" : "Waits for the agent to resume";
  const timeline = buildActionTimeline({
    steps: campaign.steps,
    stepIndex: doneSteps.length,
    scheduledAt: enrollment.nextActionAt,
    connectionSentAt: enrollment.connectionSentAt,
    sentMessageAts: facts?.sequenceOutboundAts,
    connectionAccepted: canSendCampaignMessage(enrollment, lead),
    sequenceStopped: replied,
    repliedAt: facts?.lastInboundAt,
  }).map((item) =>
    replied || item.status === "completed"
      ? item
      : {
          ...item,
          status: paused ? ("upcoming" as const) : ("cancelled" as const),
          at: undefined,
          estimated: undefined,
          note: paused ? pausedNote : "Not sent",
        },
  );

  return { ...summary, stage, timeline };
}

// Everything the /leads panel needs for one lead: its queued actions, and the
// status summary it falls back to when nothing is queued.
export async function getLeadOutreach(workspaceId: string, leadId: string) {
  // The open panel asks every few seconds: one workspace read serves both.
  const settings = readSettings(workspaceId);
  const [{ actions }, summary] = await Promise.all([
    loadScheduledActionData(workspaceId, { leadId }, settings),
    getLeadOutreachSummary(workspaceId, leadId, settings),
  ]);
  const [next] = actions;
  if (!summary || !next) return { actions, summary };
  // The summary is worded for a lead with nothing queued. The API returns it next
  // to the queue, where it said that the sequence had ended.
  return {
    actions,
    summary: { ...summary, detail: next.blockedReason || "The next step is scheduled.", timeline: next.timeline },
  };
}
