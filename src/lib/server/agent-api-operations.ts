import "server-only";

import { z } from "zod";
import {
  INTENT_SIGNAL_TRIGGERS,
  intentSignalSetupError,
  classicAgentSignalSources,
  leadHasSignal,
} from "@/lib/intent-signals";
export { agentMcpTools, agentToolInputSchemas } from "@/lib/agent-tools";
import {
  allowOutreachOnAgent,
  claimActionSlot,
  recordManualActionSlot,
  consumeDailyQuota,
  hasDailyQuotaRemaining,
  createAgent,
  createCampaign,
  enrollGroupInCampaign,
  getAgent,
  createConversationMessage,
  deleteAgent,
  findLeadForWorkspace,
  getCampaign,
  getCampaignEnrollment,
  getConversation,
  getBackfeedMode,
  getDailyQuotaUsage,
  getLinkedInAccountForWorkspace,
  getProductProfile,
  listAgents,
  listActivityDays,
  listAutomationRuns,
  listCampaigns,
  listLinkedInAccounts,
  listAnsweredConversations,
  listConversations,
  listGroups,
  getLeadsByIds,
  pauseAgent,
  resumeAgent,
  setAgentLeadsOnly,
  setOutreachPolicyForGroup,
  setSendWindowForGroup,
  updateAgent,
  updateCampaign,
  updateOwnerAppTheme,
  updateWorkspaceSettings,
  updateWorkspaceTimezone,
  upsertProductProfile,
  takeBackAgent,
} from "./data";
import { sumAgentLeadTotals } from "@/lib/agent-lead-totals";
import {
  MAX_WRITING_INSTRUCTIONS_CHARS,
  NEW_AGENT_MESSAGE_TONE,
  sendWindowForOutreachAttach,
  writingRulesEnabledFor,
} from "@/lib/agent-setup-defaults";
import {
  buildDefaultAiOutreachSteps,
  campaignStepsFromActions,
  campaignActionsFromSteps,
  writingRulesSchema,
  outreachSequenceActionSchema,
  sequenceHasManualCopy,
} from "./campaign-sequence";
import { getLeadOutreach, listScheduledActions, loadScheduledActionData } from "./scheduled-actions";
import { loadAgentStatusFacts } from "./agent-status";
import { stepHasVariant, unknownPlaceholder, unknownPlaceholderMessage } from "./outreach-rules";
import { invalidateWorkspaceLists } from "./workspace-list-cache";
import {
  listLeadMessages,
  refreshWorkspaceIdentity,
  resolveSenderAccountIds,
  syncCampaignBookingLinks,
} from "./workspace-actions";
import { SPACING_MINUTES } from "./send-schedule";
import { enrollmentsBeforeTakeover } from "./takeover-counts";
import { linkedInSource } from "@/lib/competitor-pages";
import {
  INVALID_SCHEDULING_LINK_MESSAGE,
  normalizeSchedulingLink,
  resolveBookingLink,
} from "@/lib/scheduling-link";
import { findLinkedInChatWithAttendee, sendLinkedInMessage } from "./linkedin";
import { isValidTimeZone, resolveTimeZone } from "@/lib/time-zone";
import type { AgentApiContext } from "./agent-api";
import { cachedEnrollmentPreviews, cachedLeadPreviews, cachedSearchableLeads } from "./workspace-list-cache";
import type {
  Agent, Campaign, CampaignEnrollmentPreview, CampaignReplyHandling, CampaignStep, LeadPreview, SendWindow,
} from "./types";
import {
  conversationCategory,
  conversationHasMeetingBooked,
  withOlderReplies,
} from "@/lib/conversation-category";
import {
  statsRangeStartMs,
  WORKSPACE_STATS_RANGES,
} from "@/lib/workspace-stats-range";
import {
  analyzeWebsiteResource,
  asAgentError,
  completeFollowUpResource,
  deleteGroupResource,
  draftAgentSetupResource,
  exportLeadsResource,
  getChatMessagesResource,
  checkCsvLeads,
  importCsvLeadsResource,
  listInboxResource,
  listWorkspaceResources,
  refuseRepeatedReply,
  replyToChatResource,
  sendAssistantReply,
  runScheduledActionNowResource,
  stopLeadOutreachResource,
  switchWorkspaceResource,
} from "./agent-api-actions";
import {
  addRestrictionsResource,
  cancelTeamInviteResource,
  createWorkspaceResource,
  deleteWorkspaceResource,
  disconnectAssistantResource,
  editScheduledMessageResource,
  findLinkedInSearchLeadsResource,
  getChatAttachmentResource,
  getLinkedInHealthResource,
  inviteTeammateResource,
  listAssistantsResource,
  listRestrictionsResource,
  listTeamResource,
  removeRestrictionResource,
  removeTeammateResource,
  suggestCompetitorsResource,
  updateProfilePhotoResource,
} from "./agent-api-workspace";
import {
  productProfileIsReadyForSteal,
  targetingFromProductProfile,
} from "@/lib/steal-customers-targeting";
import { countAcceptedConnections, countRepliedLeads } from "@/lib/outreach-stage";
import { countSendsInRange, pipelineValue } from "@/lib/overview-summary";
import { accountAfterAgentEdit, campaignSenderIds, enrollmentSenderId } from "@/lib/sender-rotation";
import { buildAbResults } from "@/lib/ab-test-stats";
import { buildActivityTotalsFromLive, mergeActivityTotals, toActivityDayKey } from "@/lib/activity-overview";
import { buildAgentMetrics } from "@/lib/agent-metrics";
import { describeAgentStatus, formatStatusTime } from "@/lib/agent-status";
import { nextQueuedAction, sendKind } from "@/lib/agent-next-send";
import { APP_THEMES, type AppTheme } from "@/lib/app-theme";
import { INVITE_WITHDRAW_AFTER_DAYS_OPTIONS } from "@/lib/linkedin-health";
import { leadStage, STAGE_REPLIED, enrollmentProgressStage } from "@/lib/outreach-stage";

export class AgentApiOperationError extends Error {
  status: number;
  details?: unknown;

  constructor(message: string, status: number, details?: unknown) {
    super(message);
    // Lets action-errors.ts recognize it without importing this module.
    this.name = "AgentApiOperationError";
    this.status = status;
    this.details = details;
  }
}

// Every targeting field is mandatory regardless of mode - an agent may not
// run with a partial setup (matches the createAgent/updateAgent guard in data.ts).
const agentFiltersSchema = z.object({
  titles: z.array(z.string().trim().min(1)).min(1, "at least one job title is required"),
  industries: z.array(z.string().trim().min(1)).min(1, "at least one industry is required"),
  locations: z.array(z.string().trim().min(1)).min(1, "at least one location is required"),
  keywords: z.array(z.string().trim().min(1)).min(1, "at least one keyword is required"),
});

// The setup form refuses these too. A website instead of a LinkedIn page used to
// be saved and then searched for as a person, so the agent found nobody.
const linkedInPagesSchema = z
  .array(z.string().trim().transform((value, context) => {
    const page = linkedInSource(value);
    if (page) return page.url;
    context.addIssue({
      code: "custom",
      message: "Use LinkedIn company or profile links, such as https://www.linkedin.com/company/acme.",
    });
    return z.NEVER;
  }))
  .default([]);

const agentSignalSourcesSchema = z.object({
  competitorUrls: linkedInPagesSchema,
  founderUrls: linkedInPagesSchema,
  keywords: z.array(z.string().trim().min(1)).default([]),
  // Intent signals for a classic (ICP) agent. With any of these set the agent
  // saves only people who carry one, instead of searching by title.
  triggers: z.array(z.enum(INTENT_SIGNAL_TRIGGERS)).max(INTENT_SIGNAL_TRIGGERS.length).optional(),
  hiringRoles: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
});

// The same check the setup form runs: a ticked signal with nothing to look for.
function intentSignalIssue(
  mode: string,
  signalSources: Parameters<typeof classicAgentSignalSources>[0] | undefined,
) {
  if (mode === "steal_customers" || mode === "outreach") return "";
  const sources = classicAgentSignalSources(signalSources || {});
  if (!sources.triggers?.length) return "";
  return intentSignalSetupError({
    triggers: sources.triggers,
    hiringRoles: sources.hiringRoles || [],
    keywords: sources.keywords,
    competitorUrls: sources.competitorUrls,
    founderUrls: sources.founderUrls,
  });
}

const sendWindowSchema = z.enum(["always", "business", "extended"]);

// Matches the three "When a lead replies" choices on the agent setup form.
const replyHandlingSchema = z.enum(["handoff", "ai_until_interest", "ai_until_booked"]);

const bookingLinkSchema = z
  .string()
  .trim()
  .max(500)
  .refine(
    (value) => !value || normalizeSchedulingLink(value) !== null,
    INVALID_SCHEDULING_LINK_MESSAGE,
  );

// Shared outreach fields: creating or updating a lead finder can set the same
// reply mode, calendar link, and handoff-email preference the GUI controls.
const agentOutreachFields = {
  // When true (or when replyHandling is set on create), attach the default AI
  // connection + 3-message sequence used by the app launch form.
  setupOutreach: z.boolean().optional(),
  replyHandling: replyHandlingSchema.optional(),
  // Per-agent override for ai_until_booked. Empty falls back to My Product.
  bookingLink: bookingLinkSchema.optional(),
  // Only used when replyHandling is handoff (stop after first reply / manual).
  // Default true so the user is emailed when the first reply lands.
  notifyOnReply: z.boolean().optional(),
  sendWindow: sendWindowSchema.optional(),
  steps: z.array(outreachSequenceActionSchema).min(1).max(20).optional(),
  messageTone: z.enum(["professional", "conversational", "direct"]).optional(),
  campaignGoal: z.enum(["warm", "demo"]).optional(),
  writingRulesEnabled: z.boolean().optional(),
  replyWritingRules: writingRulesSchema.optional(),
  // Empty string clears them.
  writingInstructions: z.string().trim().max(MAX_WRITING_INSTRUCTIONS_CHARS).optional(),
  // Accounts that share the sending with the main one. An empty list stops sharing.
  senderAccountIds: z.array(z.string().trim().min(1)).max(50).optional(),
  skipExistingConnections: z.boolean().optional(),
} as const;

export const createAgentPayloadSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    groupName: z.string().trim().min(1).max(120),
    linkedInAccountId: z.string().trim().min(1).optional(),
    mode: z
      .enum(["prompt", "filters", "signals", "steal_customers", "outreach"])
      .default("signals"),
    // Optional for steal_customers: My Product fills prompt/filters server-side.
    // Optional for outreach: CSV import supplies the people.
    prompt: z.string().trim().max(4000).optional(),
    filters: agentFiltersSchema.optional(),
    signalSources: agentSignalSourcesSchema.default({
      competitorUrls: [],
      founderUrls: [],
      keywords: [],
    }),
    csvContents: z.string().max(1_000_000).optional(),
    importSource: z.enum(["csv", "search"]).optional(),
    ...agentOutreachFields,
  })
  .superRefine((value, ctx) => {
    if (value.mode === "steal_customers") {
      const competitorUrls = value.signalSources?.competitorUrls || [];
      const founderUrls = value.signalSources?.founderUrls || [];
      if (!competitorUrls.length && !founderUrls.length) {
        ctx.addIssue({
          code: "custom",
          path: ["signalSources"],
          message:
            "Steal Customers requires at least one competitorUrls or founderUrls LinkedIn URL (company, founder, or employee profile).",
        });
      }
      return;
    }
    if (value.mode === "outreach") {
      if (value.csvContents !== undefined && !value.csvContents.trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["csvContents"],
          message: "csvContents is empty",
        });
      }
      return;
    }
    const signalIssue = intentSignalIssue(value.mode, value.signalSources);
    if (signalIssue) {
      ctx.addIssue({ code: "custom", path: ["signalSources"], message: signalIssue });
    }
    if (!value.prompt?.trim()) {
      ctx.addIssue({
        code: "custom",
        path: ["prompt"],
        message: "prompt is required",
      });
    }
    if (!value.filters) {
      ctx.addIssue({
        code: "custom",
        path: ["filters"],
        message: "filters are required",
      });
    }
  });

// Partial edit: omitted fields keep the agent's current values, exactly like
// the prefilled UI edit form.
export const updateAgentPayloadSchema = z.object({
  agentId: z.string().trim().min(1),
  name: z.string().trim().min(1).max(120).optional(),
  groupName: z.string().trim().min(1).max(120).optional(),
  linkedInAccountId: z.string().trim().min(1).optional(),
  mode: z.enum(["prompt", "filters", "signals", "steal_customers", "outreach"]).optional(),
  prompt: z.string().trim().min(1).max(4000).optional(),
  filters: agentFiltersSchema.optional(),
  signalSources: agentSignalSourcesSchema.optional(),
  // The window lives on the campaigns built on this agent's lead group, so a
  // change here applies to all of them - exactly what the agent edit form does.
  status: z.enum(["active", "paused"]).optional(),
  leadsOnly: z.boolean().optional(),
  ...agentOutreachFields,
});

const stringList = z.array(z.string().trim().min(1)).optional();

export const updateProductProfilePayloadSchema = z.object({
  websiteUrl: z.string().trim().max(500).optional(),
  description: z.string().trim().max(8000).optional(),
  companyName: z.string().trim().max(200).optional(),
  industry: z.string().trim().max(200).optional(),
  companySize: z.string().trim().max(120).optional(),
  painPointsText: z.string().trim().max(8000).optional(),
  pricingDetails: z.string().trim().max(4000).optional(),
  schedulingLink: z.string().trim().max(500).refine(
    (value) => normalizeSchedulingLink(value) !== null,
    INVALID_SCHEDULING_LINK_MESSAGE,
  ).optional(),
  keyFeatures: stringList,
  socialProof: stringList,
  linkedInCompanyPage: z.string().trim().max(500).optional(),
  useCases: stringList,
  targetBuyers: stringList,
  buyerTitles: stringList,
  roleVocabulary: stringList,
  industries: stringList,
  companySizes: stringList,
  painPoints: stringList,
  keywords: stringList,
  preferredLocations: stringList,
  averageTicketSize: z.number().nonnegative().optional(),
});

// Same bounds as the human settings form (saveSettingsAction); omitted fields
// keep their current values.
export const updateSettingsPayloadSchema = z.object({
  dailyInviteLimit: z.number().int().min(1).max(100).optional(),
  dailyMessageLimit: z.number().int().min(1).max(200).optional(),
  aiFollowUpDelayMinutes: z.number().int().min(0).max(10080).optional(),
  aiFollowUpEnabled: z.boolean().optional(),
  dailyDigestEmailEnabled: z.boolean().optional(),
  dailyDigestHour: z.number().int().min(0).max(23).optional(),
  // The Settings outreach switch. Lead finding keeps running while it is on.
  outreachPaused: z.boolean().optional(),
  // The Settings Backfeed switch. False also puts moved invites back.
  backfeedEnabled: z.boolean().optional(),
  inviteWithdrawAfterDays: z.literal([0, ...INVITE_WITHDRAW_AFTER_DAYS_OPTIONS]).optional(),
  // Saved on the owner, not the workspace, like the color picker in Settings.
  appTheme: z.enum(APP_THEMES.map(({ id }) => id) as [AppTheme, ...AppTheme[]]).optional(),
  // Stored on the workspace rather than in settings, but it is the same picker
  // on the same Settings page - and it decides which local day the daily caps
  // reset on and when each send window opens.
  timeZone: z.string().trim().min(1).max(80).optional(),
});

export const listLeadsPayloadSchema = z.object({
  groupId: z.string().trim().min(1).optional(),
  query: z.string().trim().max(200).optional(),
  minFitScore: z.number().min(0).max(100).optional(),
  outreachStatus: z.enum(["new", "invited", "connected", "messaged", "replied", "declined", "stopped"]).optional(),
  // Same choices as the Signal filter on the Leads screen.
  signal: z.enum(["funding", "hiring", "new_job", "topic_post", "engagement"]).optional(),
  sortBy: z.enum(["fit_score_desc", "fit_score_asc", "newest", "oldest"]).default("fit_score_desc"),
  limit: z.number().int().min(1).max(200).default(100),
  offset: z.number().int().min(0).default(0),
});

export const getLeadPayloadSchema = z.object({
  leadId: z.string().trim().min(1),
});

export const listConversationsPayloadSchema = z.object({
  limit: z.number().int().min(1).max(100).default(50),
  filter: z.enum(["all", "successful", "booked", "interested", "follow", "denied"]).default("all"),
  query: z.string().trim().max(200).optional(),
  offset: z.number().int().min(0).default(0),
});

export const getStatsPayloadSchema = z.object({
  range: z.enum(WORKSPACE_STATS_RANGES).default("all"),
  // Off by default: the day counts need every conversation and stored day.
  includeDaily: z.boolean().default(false),
});

export const listActivityPayloadSchema = z.object({
  limit: z.number().int().min(1).max(200).default(100),
});

export const listScheduledActionsPayloadSchema = z.object({
  // Only the leads a single lead finder sourced, matching the Actions page filter.
  agentId: z.string().trim().min(1).optional(),
  limit: z.number().int().min(1).max(200).default(50),
  offset: z.number().int().min(0).default(0),
});

export async function getAgentWorkspaceContext(context: AgentApiContext) {
  const workspaceId = context.workspace.id;
  const [profile, linkedInAccounts, agents, groups, leads, quotaUsage, workspaces, backfeedMode] =
    await Promise.all([
      getProductProfile(workspaceId),
      listLinkedInAccounts(workspaceId),
      listAgents(workspaceId),
      listGroups(workspaceId),
      cachedLeadPreviews(workspaceId),
      getDailyQuotaUsage(workspaceId, context.workspace.timezone),
      listWorkspaceResources(context),
      // Read only while the switch is on: "paused" is the one state the
      // setting itself cannot show.
      context.workspace.settings.backfeedEnabled === true ? getBackfeedMode(workspaceId) : undefined,
    ]);

  const timeZone = resolveTimeZone(context.workspace.timezone);
  // Caps count per LinkedIn account. The top-level numbers describe the first
  // connected account (the one a single-account workspace has); byAccount has
  // every account's own count.
  const usageByAccount = await Promise.all(
    linkedInAccounts.map(async (account) => ({
      account,
      usage: Object.values(
        await getDailyQuotaUsage(workspaceId, context.workspace.timezone, account.id),
      )[0] || { invites: 0, messages: 0 },
    })),
  );
  const [today] = Object.entries(quotaUsage)[0] || [""];
  const usedToday = usageByAccount[0]?.usage || { invites: 0, messages: 0 };
  const { dailyInviteLimit, dailyMessageLimit } = context.workspace.settings;

  return {
    workspace: {
      id: context.workspace.id,
      name: context.workspace.name,
      billingStatus: context.workspace.billing?.status ?? null,
      // Every timestamp this API returns is a UTC ISO instant; the workspace
      // renders and counts all of them in this zone, so report times in it.
      timeZone,
      settings: context.workspace.settings,
      ...(backfeedMode ? { backfeedMode } : {}),
    },
    currentWorkspaceId: workspaces.currentWorkspaceId,
    workspaces: workspaces.workspaces,
    // What the scheduler will actually allow today, so progress can be
    // explained without guessing why a queue is not moving.
    sending: {
      timeZone,
      today,
      invites: {
        used: usedToday.invites,
        limit: dailyInviteLimit,
        remaining: Math.max(0, dailyInviteLimit - usedToday.invites),
      },
      messages: {
        used: usedToday.messages,
        limit: dailyMessageLimit,
        remaining: Math.max(0, dailyMessageLimit - usedToday.messages),
      },
      byAccount: usageByAccount.map(({ account, usage }) => ({
        linkedInAccountId: account.id,
        displayName: account.displayName,
        invites: { used: usage.invites, remaining: Math.max(0, dailyInviteLimit - usage.invites) },
        messages: { used: usage.messages, remaining: Math.max(0, dailyMessageLimit - usage.messages) },
      })),
      // Invites and follow-ups share one line per LinkedIn account. AI replies
      // skip the send window and that queue, then wait a random 2-15 minutes.
      spacingMinutes: SPACING_MINUTES,
      guidance:
        "Invite and message caps apply to each LinkedIn account separately (see byAccount) and reset at local midnight in timeZone. Each lead finder's send window (always, business, extended) decides the hours connection requests and follow-ups may go out, measured in each lead's own time zone (resolved from their profile location; timeZone is the fallback when it cannot be). AI replies ignore that window and wait a random 2 to 15 minutes after the inbound message. Use omentir_list_scheduled_actions for the exact planned send times of invites and follow-ups.",
    },
    setup: {
      hasProductProfile: Boolean(profile?.description?.trim()),
      linkedInConnected: linkedInAccounts.length > 0,
      linkedInDisplayName: linkedInAccounts[0]?.displayName ?? null,
      // Full list so a caller can pick a specific `linkedInAccountId` when the
      // workspace has more than one connected account.
      linkedInAccounts: linkedInAccounts.map((account) => ({
        id: account.id,
        accountId: account.accountId,
        displayName: account.displayName,
        status: account.status,
      })),
    },
    productProfile: profile
      ? {
          companyName: profile.companyName,
          websiteUrl: profile.websiteUrl,
          description: profile.description,
          // Workspace-wide booking link used by until-booked agents
          // when the campaign has no override.
          schedulingLink: profile.schedulingLink || "",
          targetBuyers: profile.targetBuyers,
          buyerTitles: profile.buyerTitles,
          industries: profile.industries,
          preferredLocations: profile.preferredLocations,
          painPoints: profile.painPoints,
          keywords: profile.keywords,
          averageTicketSize: profile.averageTicketSize ?? null,
        }
      : null,
    counts: {
      agents: agents.length,
      groups: groups.length,
      leads: leads.length,
    },
    resources: {
      mcp: "/api/agent/v1/mcp",
      workspaces: "/api/agent/v1/workspaces",
      productProfile: "/api/agent/v1/product-profile",
      linkedinAccounts: "/api/agent/v1/linkedin-accounts",
      team: "/api/agent/v1/team",
      restrictions: "/api/agent/v1/restrictions",
      assistants: "/api/agent/v1/assistants",
      agents: "/api/agent/v1/agents",
      groups: "/api/agent/v1/groups",
      leads: "/api/agent/v1/leads",
      activity: "/api/agent/v1/activity",
      scheduledActions: "/api/agent/v1/scheduled-actions",
      conversations: "/api/agent/v1/conversations",
      inbox: "/api/agent/v1/inbox",
      stats: "/api/agent/v1/stats",
      settings: "/api/agent/v1/settings",
      openapi: "/api/agent/v1/openapi.json",
      guide: "/agents.md",
    },
  };
}

// Headline numbers shown on the Omentir dashboard, computed with the exact
// same rules as overview-view.tsx so the API and the UI never disagree.
// range defaults to all-time so existing callers keep the lifetime totals.
export async function getWorkspaceStatsResource(context: AgentApiContext, payload?: unknown) {
  const parsed = getStatsPayloadSchema.safeParse(payload || {});
  if (!parsed.success) {
    throw new AgentApiOperationError("Invalid stats payload.", 400, parsed.error.flatten());
  }

  const workspaceId = context.workspace.id;
  const timeZone = resolveTimeZone(context.workspace.timezone);
  const rangeStart = statsRangeStartMs(parsed.data.range, timeZone);
  const [profile, leads, enrollments, agents, groups] = await Promise.all([
    getProductProfile(workspaceId),
    cachedLeadPreviews(workspaceId),
    cachedEnrollmentPreviews(workspaceId).then((list) => enrollmentsBeforeTakeover(workspaceId, list)),
    listAgents(workspaceId),
    listGroups(workspaceId),
  ]);

  const totalLeads = leads.length;
  const hotOpportunities = sumAgentLeadTotals(agents, groups, leads);
  const acceptedConnections = countAcceptedConnections(leads, enrollments);
  const repliedLeads = countRepliedLeads(leads, enrollments);
  // Overview only windows invites and messages. Pipeline, accepted connections
  // and people who replied stay lifetime so a 7-day view does not shrink them.
  const { invitationsSent, messagesSent, repliesReceived } = countSendsInRange(
    leads,
    enrollments,
    rangeStart,
  );
  const daily = parsed.data.includeDaily
    ? await dailyActivity(workspaceId, leads, enrollments, rangeStart)
    : undefined;
  const averageTicketSize = profile?.averageTicketSize;
  const pipelineGenerated = pipelineValue(repliedLeads, averageTicketSize) ?? null;

  return {
    range: parsed.data.range,
    timeZone,
    stats: {
      totalLeads,
      hotOpportunities,
      acceptedConnections,
      repliedLeads,
      invitationsSent,
      messagesSent,
      repliesReceived,
      averageTicketSize: averageTicketSize ?? null,
      pipelineGenerated,
      activeAgents: agents.filter(
        (agent) => agent.status === "active" || agent.status === "running",
      ).length,
      pausedAgents: agents.filter((agent) => agent.status === "paused").length,
    },
    ...(daily ? { daily } : {}),
  };
}

// The Overview chart: leads found, people contacted, replies and meetings per
// day. Stored days keep the work of agents that were deleted since.
async function dailyActivity(
  workspaceId: string,
  leads: LeadPreview[],
  enrollments: CampaignEnrollmentPreview[],
  rangeStart: number | null,
) {
  const [conversations, days] = await Promise.all([
    listConversations(workspaceId, 500),
    listActivityDays(workspaceId, 400),
  ]);
  const firstDay = (rangeStart && toActivityDayKey(new Date(rangeStart).toISOString())) || "";
  return mergeActivityTotals(
    buildActivityTotalsFromLive({ leads, enrollments, conversations }),
    days.map(({ day, found, contacted, replies, meetingsBooked }) => ({
      dateKey: day,
      found,
      contacted,
      replies,
      meetingsBooked,
    })),
  )
    .filter((point) => point.dateKey >= firstDay)
    .map(({ dateKey, ...counts }) => ({ day: dateKey, ...counts }));
}

// The send window and reply policy live on the campaigns built on an agent's
// lead group, so they have to be read back from those campaigns. An agent with
// no campaign discovers leads but never sends until setupOutreach / the app
// attaches a sequence.
function agentOutreachSummary(agent: Agent, campaigns: Campaign[]) {
  const own = campaigns.filter((campaign) => campaign.groupId === agent.targetGroupId);
  const active = own.filter((campaign) => campaign.status === "active");
  const primary = active[0] || own[0];
  return {
    // Unset on a campaign means the historical round-the-clock behaviour.
    sendWindow: primary?.sendWindow || (own.length ? "always" : null),
    outreach: {
      configured: own.length > 0,
      activeSequences: active.length,
      replyHandling: primary?.replyHandling || null,
      bookingLink: primary?.bookingLink || null,
      notifyOnReply: primary?.notifyOnReply ?? null,
      messageTone: primary?.messageTone || null,
      campaignGoal: primary?.campaignGoal || null,
      writingRulesEnabled: primary ? writingRulesEnabledFor(primary) : false,
      writingInstructions: primary?.writingInstructions || null,
      replyWritingRules: primary?.replyWritingRules ?? {},
      senderAccountIds: primary ? campaignSenderIds(primary) : [],
      skipExistingConnections: primary?.skipExistingConnections ?? false,
      steps: campaignActionsFromSteps(primary?.steps ?? []),
      stepCount: primary?.steps?.length || 0,
    },
  };
}

async function resolveBookingLinkForMode(
  workspaceId: string,
  replyHandling: CampaignReplyHandling,
  bookingLink?: string,
) {
  if (replyHandling !== "ai_until_booked") return "";
  const fromPayload = bookingLink !== undefined ? normalizeSchedulingLink(bookingLink) : null;
  if (fromPayload === null && bookingLink) {
    throw new AgentApiOperationError(
      INVALID_SCHEDULING_LINK_MESSAGE,
      400,
    );
  }
  if (fromPayload) return fromPayload;
  const profile = await getProductProfile(workspaceId);
  const fromProduct = resolveBookingLink(profile?.schedulingLink);
  if (fromProduct) return fromProduct;
  throw new AgentApiOperationError(
    'Continue-until-booked requires a demo booking link. Pass bookingLink, or set schedulingLink on the product profile with omentir_update_product_profile.',
    400,
  );
}

// The reply mode when the caller names none. The app starts a new agent's AI
// outreach on "until booked", the only mode that sends the booking link, and an
// agent made by an assistant used to stop at interest and never send it. That
// mode needs a link, so without one the earlier default stays. It also stays
// for hand-written messages, where the app does not let the AI book either.
async function defaultReplyHandling(
  workspaceId: string,
  bookingLink: string | undefined,
  steps: CampaignStep[] | undefined,
): Promise<CampaignReplyHandling> {
  if (steps && sequenceHasManualCopy(steps)) return "ai_until_interest";
  const profile = await getProductProfile(workspaceId);
  return resolveBookingLink(bookingLink, profile?.schedulingLink)
    ? "ai_until_booked"
    : "ai_until_interest";
}

function parseOutreachSteps(value: unknown): CampaignStep[] | undefined {
  if (value === undefined) return undefined;
  const steps = campaignStepsFromActions(value);
  if (!steps) {
    throw new AgentApiOperationError(
      "Invalid outreach steps. Pass 1-20 connect/message/follow actions.",
      400,
    );
  }
  const typo = unknownPlaceholder(steps);
  if (typo) throw new AgentApiOperationError(unknownPlaceholderMessage(typo), 400);
  return steps;
}

const EMPTY_OUTREACH_FILTERS = {
  titles: [] as string[],
  industries: [] as string[],
  locations: [] as string[],
  keywords: [] as string[],
};

// A full plan, a name already in use or a missing answer: the assistant has to
// hear which, or it reports "internal error" and tries again.
function couldNotSave(error: unknown): never {
  asAgentError(error, "Could not save the agent.", 409);
}

async function ensureOutreachCampaign(input: {
  workspaceId: string;
  agent: Agent;
  linkedInAccountId: string;
  replyHandling: CampaignReplyHandling;
  bookingLink: string;
  notifyOnReply: boolean;
  sendWindow: SendWindow;
  steps?: CampaignStep[];
  messageTone?: string;
  campaignGoal?: "warm" | "demo";
  writingInstructions?: string;
  writingRulesEnabled?: boolean;
  replyWritingRules?: Campaign["replyWritingRules"];
  senderAccountIds?: string[];
  skipExistingConnections?: boolean;
}) {
  const steps = input.steps ?? buildDefaultAiOutreachSteps();
  const usesAiMessages = steps.some(
    (step) => step.type === "message" && !step.messageTemplate.trim(),
  );
  if (usesAiMessages) {
    const profile = await getProductProfile(input.workspaceId);
    // AI-written messages need product context, same gate as the app launch path.
    if (!(profile?.description || profile?.painPointsText)) {
      throw new AgentApiOperationError(
        "Add a product profile (description or pain points) before setting up AI outreach.",
        409,
      );
    }
  }

  const campaign = await createCampaign(input.workspaceId, {
    name: `${input.agent.name} outreach`,
    groupId: input.agent.targetGroupId,
    linkedInAccountId: input.linkedInAccountId,
    status: "active",
    steps,
    replyHandling: input.replyHandling,
    ...(input.bookingLink ? { bookingLink: input.bookingLink } : {}),
    notifyOnReply: input.notifyOnReply,
    sendWindow: input.sendWindow,
    messageTone: input.messageTone || NEW_AGENT_MESSAGE_TONE,
    ...(input.campaignGoal ? { campaignGoal: input.campaignGoal } : {}),
    ...(input.writingRulesEnabled !== undefined ? { writingRulesEnabled: input.writingRulesEnabled } : {}),
    ...(input.writingInstructions ? { writingInstructions: input.writingInstructions } : {}),
    ...(input.replyWritingRules ? { replyWritingRules: input.replyWritingRules } : {}),
    ...(input.senderAccountIds?.length ? { senderAccountIds: input.senderAccountIds } : {}),
    ...(input.skipExistingConnections !== undefined
      ? { skipExistingConnections: input.skipExistingConnections }
      : {}),
  }).catch(couldNotSave);
  // The next tick queues whoever this misses. Failing here took the agent back
  // and left its campaign writing to the leads of a group others fill.
  await enrollGroupInCampaign(input.workspaceId, campaign).catch((error) => {
    console.error(`Queueing the leads of campaign ${campaign.id} failed. The next tick does it.`, error);
  });
  return campaign;
}

export async function listAgentResources(context: AgentApiContext) {
  const [agents, campaigns] = await Promise.all([
    listAgents(context.workspace.id),
    listCampaigns(context.workspace.id),
  ]);

  return {
    timeZone: resolveTimeZone(context.workspace.timezone),
    agents: agents.map((agent) => ({
      ...agent,
      ...agentOutreachSummary(agent, campaigns),
    })),
  };
}

export async function getProductProfileResource(context: AgentApiContext) {
  return { productProfile: await getProductProfile(context.workspace.id) };
}

export async function updateProductProfileResource(context: AgentApiContext, payload: unknown) {
  const parsed = updateProductProfilePayloadSchema.safeParse(payload);
  if (!parsed.success) {
    throw new AgentApiOperationError("Invalid product profile payload.", 400, parsed.error.flatten());
  }

  const current = await getProductProfile(context.workspace.id);
  const timestampSafeProfile = {
    websiteUrl: current?.websiteUrl || "",
    description: current?.description || "",
    companyName: current?.companyName || "",
    industry: current?.industry || "",
    companySize: current?.companySize || "",
    painPointsText: current?.painPointsText || "",
    pricingDetails: current?.pricingDetails || "",
    schedulingLink: current?.schedulingLink || "",
    keyFeatures: current?.keyFeatures || [],
    socialProof: current?.socialProof || [],
    linkedInCompanyPage: current?.linkedInCompanyPage || "",
    useCases: current?.useCases || [],
    targetBuyers: current?.targetBuyers || [],
    buyerTitles: current?.buyerTitles || [],
    roleVocabulary: current?.roleVocabulary || [],
    industries: current?.industries || [],
    companySizes: current?.companySizes || [],
    painPoints: current?.painPoints || [],
    keywords: current?.keywords || [],
    preferredLocations: current?.preferredLocations || [],
    averageTicketSize: current?.averageTicketSize,
  };

  const { schedulingLink, websiteUrl, companyName } = parsed.data;
  // Stored the way Workspace stores it, so agents using it can be matched later.
  const bookingLink =
    schedulingLink === undefined ? undefined : normalizeSchedulingLink(schedulingLink) || "";
  const profile = await upsertProductProfile(context.workspace.id, {
    ...timestampSafeProfile,
    ...parsed.data,
    ...(bookingLink === undefined ? {} : { schedulingLink: bookingLink }),
  });
  if (websiteUrl !== undefined || companyName !== undefined) {
    refreshWorkspaceIdentity(context.workspace.id, {
      websiteUrl: profile.websiteUrl,
      companyName: profile.companyName,
    });
  }
  if (bookingLink) {
    await syncCampaignBookingLinks(context.workspace.id, current?.schedulingLink, bookingLink);
  }

  return { productProfile: profile };
}

export async function createAgentResource(context: AgentApiContext, payload: unknown) {
  const parsed = createAgentPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    throw new AgentApiOperationError("Invalid agent payload.", 400, parsed.error.flatten());
  }

  const input = parsed.data;
  const isStealCustomers = input.mode === "steal_customers";
  const competitorUrls = input.signalSources?.competitorUrls || [];
  const founderUrls = input.signalSources?.founderUrls || [];
  if (isStealCustomers && !competitorUrls.length && !founderUrls.length) {
    throw new AgentApiOperationError(
      "Steal Customers agents need at least one competitor or founder/employee LinkedIn URL in signalSources.",
      400,
    );
  }

  // Same requirement as the UI: an agent needs a connected LinkedIn account
  // to run discovery. Falls back to the workspace's first account when the
  // payload doesn't pick one.
  const account = await getLinkedInAccountForWorkspace(
    context.workspace.id,
    input.linkedInAccountId,
  );
  if (!account) {
    throw new AgentApiOperationError(
      input.linkedInAccountId
        ? "LinkedIn account not found or not connected."
        : "Connect LinkedIn in Omentir before creating an agent.",
      409,
    );
  }

  const isOutreachOnly = input.mode === "outreach";
  const customSteps = parseOutreachSteps(input.steps);
  if (isStealCustomers && customSteps && sequenceHasManualCopy(customSteps)) {
    throw new AgentApiOperationError(
      "Steal Customers cannot use manual templates. Post and comment context only work with AI outreach.",
      400,
    );
  }
  if (input.csvContents && !isOutreachOnly) {
    throw new AgentApiOperationError("csvContents is only valid for mode=outreach.", 400);
  }

  let prompt = input.prompt?.trim() || "";
  let filters = input.filters;
  if (isStealCustomers) {
    const productProfile = await getProductProfile(context.workspace.id);
    if (!productProfileIsReadyForSteal(productProfile)) {
      throw new AgentApiOperationError(
        "Set up the product profile (Workspace) before creating a Steal Customers agent.",
        409,
      );
    }
    const targeting = targetingFromProductProfile(productProfile);
    prompt = targeting.prompt;
    filters = targeting.filters;
  } else if (isOutreachOnly) {
    filters = filters || EMPTY_OUTREACH_FILTERS;
  } else if (!filters) {
    throw new AgentApiOperationError("filters are required.", 400);
  }

  const wantsOutreach =
    isStealCustomers ||
    isOutreachOnly ||
    input.setupOutreach === true ||
    customSteps !== undefined ||
    input.replyHandling !== undefined;
  if (wantsOutreach && input.setupOutreach === false) {
    throw new AgentApiOperationError("This mode or sequence requires outreach. Remove setupOutreach false.", 400);
  }

  if (!wantsOutreach && (input.replyWritingRules !== undefined || input.writingRulesEnabled !== undefined)) {
    throw new AgentApiOperationError("Set up outreach before changing AI writing rules.", 400);
  }
  if (!wantsOutreach && (input.senderAccountIds?.length || input.skipExistingConnections !== undefined)) {
    throw new AgentApiOperationError("Set up outreach before choosing who sends it or who it skips.", 400);
  }
  const senderAccountIds = await senderIdsFor(context.workspace.id, account.id, input.senderAccountIds ?? []);
  if (input.csvContents) await checkCsvLeads(context, input.csvContents);
  // Settled before the agent is made: a missing booking link used to fail the
  // call after that, and every retry left another agent behind.
  const replyHandling =
    input.replyHandling ??
    (await defaultReplyHandling(context.workspace.id, input.bookingLink, customSteps));
  const bookingLink = wantsOutreach
    ? await resolveBookingLinkForMode(context.workspace.id, replyHandling, input.bookingLink)
    : "";

  const agent = await createAgent(context.workspace.id, {
    name: input.name || input.groupName,
    mode: input.mode,
    prompt,
    filters,
    signalSources: isStealCustomers
      ? {
          competitorUrls,
          founderUrls,
          keywords: [],
        }
      : classicAgentSignalSources(input.signalSources || {}),
    linkedInAccountId: account.id,
    targetGroupName: input.groupName,
    leadsOnly: wantsOutreach ? undefined : true,
  }).catch(couldNotSave);

  let added: { imported: number; alreadySaved: number } | undefined;
  if (isOutreachOnly && input.csvContents) {
    try {
      const { imported, alreadySaved } = await importCsvLeadsResource(context, {
        agentId: agent.id,
        csvContents: input.csvContents,
        importSource: input.importSource,
      });
      added = { imported, alreadySaved };
    } catch (error) {
      try {
        await takeBackAgent(context.workspace.id, agent.id);
      } catch (cleanupError) {
        console.error(
          "[agent-api] failed to clean up agent after CSV import error:",
          cleanupError,
        );
      }
      throw error;
    }
  }

  // Same launch path as the app: when the caller asks for outreach (or picks a
  // reply mode), attach the sequence and reply policy immediately.
  // Steal customers always needs AI outreach (comment/post context).
  let outreachConfigured = false;
  let outreachSummary: {
    replyHandling: CampaignReplyHandling;
    bookingLink: string | null;
    notifyOnReply: boolean;
    sendWindow: SendWindow;
    messageTone: string;
    campaignGoal: "warm" | "demo" | null;
    writingRulesEnabled: boolean;
    writingInstructions: string | null;
    replyWritingRules: Campaign["replyWritingRules"];
    senderAccountIds: string[];
    skipExistingConnections: boolean;
    steps: ReturnType<typeof campaignActionsFromSteps>;
  } | null = null;

  if (wantsOutreach) {
    const notifyOnReply = input.notifyOnReply ?? true;
    const sendWindow = sendWindowForOutreachAttach(input.sendWindow, undefined);
    try {
      const campaign = await ensureOutreachCampaign({
        workspaceId: context.workspace.id,
        agent,
        linkedInAccountId: account.id,
        replyHandling,
        bookingLink,
        notifyOnReply,
        sendWindow,
        steps: customSteps,
        messageTone: input.messageTone,
        campaignGoal: input.campaignGoal,
        writingRulesEnabled: input.writingRulesEnabled,
        writingInstructions: input.writingInstructions,
        replyWritingRules: input.replyWritingRules,
        senderAccountIds,
        skipExistingConnections: input.skipExistingConnections,
      });
      outreachConfigured = true;
      outreachSummary = {
        replyHandling,
        bookingLink: bookingLink || null,
        notifyOnReply,
        sendWindow,
        messageTone: input.messageTone || NEW_AGENT_MESSAGE_TONE,
        campaignGoal: input.campaignGoal || null,
        writingRulesEnabled: writingRulesEnabledFor(campaign),
        writingInstructions: input.writingInstructions || null,
        replyWritingRules: input.replyWritingRules ?? {},
        senderAccountIds: campaignSenderIds(campaign),
        skipExistingConnections: input.skipExistingConnections ?? false,
        steps: campaignActionsFromSteps(campaign.steps),
      };
    } catch (error) {
      // Roll back the agent so a failed outreach attach does not leave a
      // half-launched finder counting against the plan limit (mirrors the UI).
      try {
        await takeBackAgent(context.workspace.id, agent.id);
      } catch (cleanupError) {
        console.error(
          "[agent-api] failed to clean up agent after outreach setup error:",
          cleanupError,
        );
      }
      throw error;
    }
  }

  const isSteal = agent.mode === "steal_customers";
  return {
    agent,
    leadGroup: { id: agent.targetGroupId, name: agent.targetGroupName },
    ...added,
    discovery: {
      status: "scheduled",
      // The first run is due immediately - discovery is not scheduled for some
      // later hour - and repeats daily at this instant's local wall-clock time.
      nextRunAt: agent.nextRunAt,
      repeats: "daily at the time the agent was created",
      timeZone: resolveTimeZone(context.workspace.timezone),
      mode: agent.mode,
      guidance: isSteal
        ? "Steal Customers: scans recent competitor and founder/employee posts, keeps fresh intent-bearing comments (max ~7 days), scores likely buyers from Workspace, and stores post URL + post text + comment + profile. Use omentir_list_leads / omentir_get_lead on this lead group."
        : isOutreachOnly
          ? "Outreach-only: no discovery run. Import more profiles with omentir_import_csv_leads."
          : "Use omentir_list_leads with this lead group id to inspect results.",
    },
    outreach: outreachConfigured
      ? {
          configured: true,
          ...outreachSummary,
          guidance: isSteal
            ? "AI outreach is required for Steal Customers (manual templates cannot carry post+comment context). replyHandling controls when you are emailed. omentir_list_scheduled_actions shows planned sends."
            : customSteps
              ? "Custom outreach sequence is active. omentir_list_scheduled_actions shows planned sends."
              : "Default AI outreach is active. replyHandling controls when you are emailed: handoff = first reply, ai_until_interest = qualified interest, ai_until_booked = meeting confirmed. omentir_list_scheduled_actions shows planned sends.",
        }
      : {
          configured: false,
          guidance:
            "This lead finder discovers and scores leads only. Call omentir_update_agent with setupOutreach true, steps, or replyHandling to attach outreach.",
        },
  };
}

async function senderIdsFor(workspaceId: string, primaryId: string | undefined, picked: string[]) {
  try {
    return await resolveSenderAccountIds(workspaceId, primaryId, picked);
  } catch (error) {
    asAgentError(error, "One of the sending LinkedIn accounts is not connected.", 409);
  }
}

export async function updateAgentResource(context: AgentApiContext, payload: unknown) {
  const parsed = updateAgentPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    throw new AgentApiOperationError("Invalid agent update payload.", 400, parsed.error.flatten());
  }

  const input = parsed.data;
  // Read first, so that steps with a mistake in them leave the agent as it was.
  const customSteps = parseOutreachSteps(input.steps);
  const agent = await getAgent(context.workspace.id, input.agentId);
  if (!agent) throw new AgentApiOperationError("Agent not found.", 404);

  // Switching the account must point at a connected account in this workspace,
  // same as the UI account picker.
  let linkedInAccountId = agent.linkedInAccountId;
  if (input.linkedInAccountId) {
    const account = await getLinkedInAccountForWorkspace(
      context.workspace.id,
      input.linkedInAccountId,
    );
    if (!account) {
      throw new AgentApiOperationError("LinkedIn account not found or not connected.", 409);
    }
    linkedInAccountId = account.id;
  }

  const nextMode = input.mode ?? agent.mode;
  const nextSignalSources = input.signalSources ?? agent.signalSources;
  if (nextMode === "steal_customers") {
    const competitorUrls = nextSignalSources?.competitorUrls || [];
    const founderUrls = nextSignalSources?.founderUrls || [];
    if (!competitorUrls.length && !founderUrls.length) {
      throw new AgentApiOperationError(
        "Steal Customers agents need at least one competitor or founder/employee LinkedIn URL in signalSources.",
        400,
      );
    }
  }

  // Checked before anything is saved.
  if (input.leadsOnly && nextMode === "outreach") {
    throw new AgentApiOperationError(
      "Outreach-only agents do not find leads, so they cannot be leads only.",
      400,
    );
  }
  if (
    input.leadsOnly &&
    (Object.keys(agentOutreachFields) as (keyof typeof agentOutreachFields)[]).some(
      (field) => input[field] !== undefined,
    )
  ) {
    throw new AgentApiOperationError("leadsOnly cannot be combined with outreach options.", 400);
  }
  const editsSenders =
    input.senderAccountIds !== undefined || input.skipExistingConnections !== undefined;
  // Only these ask for outreach. Any other outreach option changes a sequence
  // that is already there: a new tone must not start sending invites.
  const asksForOutreach =
    input.setupOutreach === true ||
    input.steps !== undefined ||
    input.replyHandling !== undefined ||
    (nextMode === "steal_customers" && agent.mode !== nextMode && !input.leadsOnly);
  if (asksForOutreach && input.setupOutreach === false) {
    throw new AgentApiOperationError("This mode or sequence requires outreach. Remove setupOutreach false.", 400);
  }
  const editsSequence =
    editsSenders ||
    [
      input.bookingLink,
      input.notifyOnReply,
      input.messageTone,
      input.campaignGoal,
      input.writingRulesEnabled,
      input.writingInstructions,
      input.replyWritingRules,
    ].some((value) => value !== undefined);
  const groupCampaigns =
    input.linkedInAccountId || editsSequence
      ? (await listCampaigns(context.workspace.id)).filter(
          (campaign) => campaign.groupId === agent.targetGroupId,
        )
      : [];
  // The account picked for the agent is also the one that sends, as on the form.
  const agents = input.linkedInAccountId ? await listAgents(context.workspace.id) : undefined;
  const mainAccountFor = (campaign: Campaign) =>
    agents
      ? accountAfterAgentEdit(campaign, { ...agent, linkedInAccountId }, agents)
      : campaign.linkedInAccountId;
  if (editsSequence && !asksForOutreach && !groupCampaigns.length) {
    throw new AgentApiOperationError(
      "This agent has no outreach yet, so there is nothing to change. Send setupOutreach true in the same call to start it.",
      400,
    );
  }
  const sendersByCampaign = new Map<string, string[]>();
  let newSequenceSenderIds: string[] = [];
  if (editsSenders) {
    if (input.senderAccountIds !== undefined) {
      for (const campaign of groupCampaigns) {
        sendersByCampaign.set(
          campaign.id,
          await senderIdsFor(context.workspace.id, mainAccountFor(campaign), input.senderAccountIds),
        );
      }
      if (!groupCampaigns.length) {
        const primaryId =
          linkedInAccountId || (await getLinkedInAccountForWorkspace(context.workspace.id))?.id;
        newSequenceSenderIds = await senderIdsFor(
          context.workspace.id,
          primaryId,
          input.senderAccountIds,
        );
      }
    }
  }

  const changesAgentConfiguration = [
    input.name,
    input.mode,
    input.prompt,
    input.filters,
    input.signalSources,
    input.linkedInAccountId,
    input.groupName,
  ].some((value) => value !== undefined);
  let updated = agent;
  if (changesAgentConfiguration) {
    // Steal customers is the only mode that stores competitor/founder URLs.
    // ICP always comes from My Product, not from client-supplied filters.
    const cleanedSignalSources =
      nextMode === "steal_customers"
        ? {
            competitorUrls: nextSignalSources?.competitorUrls || [],
            founderUrls: nextSignalSources?.founderUrls || [],
            keywords: [] as string[],
          }
        : // Kept from the stored agent when the caller sent no signalSources,
          // so renaming a signals agent does not strip its signals.
          classicAgentSignalSources(nextSignalSources || {});
    const signalIssue = intentSignalIssue(nextMode, cleanedSignalSources);
    if (signalIssue) throw new AgentApiOperationError(signalIssue, 400);

    let prompt = input.prompt ?? agent.prompt;
    let filters = input.filters ?? agent.filters;
    if (nextMode === "steal_customers") {
      const productProfile = await getProductProfile(context.workspace.id);
      if (!productProfileIsReadyForSteal(productProfile)) {
        throw new AgentApiOperationError(
          "Set up the product profile (Workspace) before saving a Steal Customers agent.",
          409,
        );
      }
      const targeting = targetingFromProductProfile(productProfile);
      prompt = targeting.prompt;
      filters = targeting.filters;
    }

    updated = await updateAgent(context.workspace.id, agent.id, {
      name: input.name ?? agent.name,
      mode: nextMode,
      prompt,
      filters,
      signalSources: cleanedSignalSources,
      ...(linkedInAccountId ? { linkedInAccountId } : {}),
      targetGroupName: input.groupName ?? agent.targetGroupName,
    }).catch(couldNotSave);
  }
  if (input.status === "paused") {
    await pauseAgent(context.workspace.id, agent.id);
    updated = { ...updated, status: "paused" };
  } else if (input.status === "active") {
    await resumeAgent(context.workspace.id, agent.id);
    updated = { ...updated, status: "active" };
  }

  if (input.leadsOnly !== undefined) {
    updated = await setAgentLeadsOnly(context.workspace.id, agent.id, input.leadsOnly);
  }
  for (const campaign of groupCampaigns) {
    const senderAccountIds = sendersByCampaign.get(campaign.id);
    if (!agents && !senderAccountIds) continue;
    await updateCampaign(context.workspace.id, campaign.id, {
      ...(agents ? { linkedInAccountId: mainAccountFor(campaign) } : {}),
      ...(senderAccountIds ? { senderAccountIds } : {}),
    });
  }

  // Applied to every sequence built on this agent's lead group, like the window
  // picker on the agent edit form.
  const sequencesRewindowed =
    input.sendWindow === undefined
      ? 0
      : await setSendWindowForGroup(context.workspace.id, updated.targetGroupId, input.sendWindow);

  if (updated.mode === "steal_customers" && customSteps && sequenceHasManualCopy(customSteps)) {
    throw new AgentApiOperationError(
      "Steal Customers cannot use manual templates. Post and comment context only work with AI outreach.",
      400,
    );
  }

  // Reply mode, calendar link, sequence, and tone. If the agent has no sequence
  // yet and the caller asks for outreach, attach one. A leads-only finder can
  // gain outreach when the caller asks for it (same as launching outreach in UI).
  const wantsOutreachPolicy = asksForOutreach || editsSequence;

  let outreach: {
    configured: boolean;
    sequencesUpdated: number;
    created: boolean;
    replyHandling?: CampaignReplyHandling | null;
    bookingLink?: string | null;
    notifyOnReply?: boolean | null;
    messageTone?: string | null;
    campaignGoal?: "warm" | "demo" | null;
    writingRulesEnabled: boolean;
    writingInstructions?: string | null;
    replyWritingRules?: Campaign["replyWritingRules"];
    senderAccountIds: string[];
    skipExistingConnections: boolean;
    steps: ReturnType<typeof campaignActionsFromSteps>;
  } | undefined;

  if (wantsOutreachPolicy) {
    const campaigns = (await listCampaigns(context.workspace.id)).filter(
      (campaign) => campaign.groupId === updated.targetGroupId,
    );
    const existing = campaigns.find((campaign) => campaign.status === "active") ?? campaigns[0];
    // An agent that already has outreach keeps the mode it runs on.
    const replyHandling =
      input.replyHandling ??
      (existing
        ? (existing.replyHandling ?? ("ai_until_interest" as CampaignReplyHandling))
        : await defaultReplyHandling(context.workspace.id, input.bookingLink, customSteps));
    // Only re-resolve the booking link when booking mode is active (or being
    // switched on). Clearing replyHandling away from booked drops the override.
    const bookingLink =
      replyHandling === "ai_until_booked"
        ? await resolveBookingLinkForMode(
            context.workspace.id,
            replyHandling,
            input.bookingLink !== undefined
              ? input.bookingLink
              : existing?.bookingLink,
          )
        : "";
    const notifyOnReply =
      input.notifyOnReply ?? existing?.notifyOnReply ?? true;
    // Missing stored window only applies when creating outreach on an agent
    // that has none yet. Existing campaigns keep their own sendWindow above.
    const sendWindow = sendWindowForOutreachAttach(input.sendWindow, existing?.sendWindow);
    // An older agent has no stored tone and keeps the voice it has.
    const messageTone =
      input.messageTone ?? (existing ? existing.messageTone : NEW_AGENT_MESSAGE_TONE);
    const campaignGoal = input.campaignGoal ?? existing?.campaignGoal;
    const writingInstructions = input.writingInstructions ?? existing?.writingInstructions;
    const replyWritingRules = input.replyWritingRules ?? existing?.replyWritingRules;
    const writingRulesEnabled = input.writingRulesEnabled ?? existing?.writingRulesEnabled;
    let steps = customSteps ?? existing?.steps;

    let senderAccountIds = existing
      ? campaignSenderIds({
          ...existing,
          senderAccountIds: sendersByCampaign.get(existing.id) ?? existing.senderAccountIds,
        })
      : [];

    let created = false;
    let sequencesUpdated = 0;
    if (!campaigns.length) {
      if (updated.leadsOnly) {
        updated = await allowOutreachOnAgent(context.workspace.id, updated.id);
      }
      const accountId =
        linkedInAccountId ||
        updated.linkedInAccountId ||
        (await getLinkedInAccountForWorkspace(context.workspace.id))?.id;
      if (!accountId) {
        throw new AgentApiOperationError(
          "Connect LinkedIn in Omentir before setting up outreach.",
          409,
        );
      }
      const campaign = await ensureOutreachCampaign({
        workspaceId: context.workspace.id,
        agent: updated,
        linkedInAccountId: accountId,
        replyHandling,
        bookingLink,
        notifyOnReply,
        sendWindow,
        steps: customSteps,
        messageTone,
        campaignGoal,
        writingRulesEnabled,
        writingInstructions,
        replyWritingRules,
        senderAccountIds: newSequenceSenderIds,
        skipExistingConnections: input.skipExistingConnections,
      });
      steps = campaign.steps;
      senderAccountIds = campaignSenderIds(campaign);
      created = true;
      sequencesUpdated = 1;
    } else {
      // The sequence is kept while an agent is leads only. Without this the
      // call reported outreach as on and nothing was ever sent.
      if (updated.leadsOnly && input.setupOutreach) {
        updated = await allowOutreachOnAgent(context.workspace.id, updated.id);
      }
      sequencesUpdated = await setOutreachPolicyForGroup(
        context.workspace.id,
        updated.targetGroupId,
        {
          replyHandling,
          bookingLink,
          notifyOnReply,
          ...(messageTone ? { messageTone } : {}),
          ...(campaignGoal ? { campaignGoal } : {}),
          ...(customSteps ? { steps: customSteps } : {}),
          ...(input.writingRulesEnabled !== undefined ? { writingRulesEnabled } : {}),
          ...(input.replyWritingRules !== undefined ? { replyWritingRules } : {}),
          ...(input.writingInstructions !== undefined
            ? { writingInstructions: input.writingInstructions }
            : {}),
          ...(input.sendWindow !== undefined ? { sendWindow: input.sendWindow } : {}),
          ...(input.skipExistingConnections !== undefined
            ? { skipExistingConnections: input.skipExistingConnections }
            : {}),
        },
      );
    }

    outreach = {
      configured: !updated.leadsOnly,
      sequencesUpdated,
      created,
      replyHandling,
      bookingLink: bookingLink || null,
      notifyOnReply,
      messageTone: messageTone || null,
      campaignGoal: campaignGoal || null,
      writingRulesEnabled: writingRulesEnabledFor({
        writingRulesEnabled, writingInstructions, replyWritingRules, steps: steps ?? [],
      }),
      writingInstructions: writingInstructions || null,
      replyWritingRules: replyWritingRules ?? {},
      senderAccountIds,
      skipExistingConnections:
        input.skipExistingConnections ?? existing?.skipExistingConnections ?? false,
      steps: campaignActionsFromSteps(steps ?? []),
    };
  }

  return {
    agent: updated,
    ...(input.sendWindow === undefined
      ? {}
      : { sendWindow: input.sendWindow, sequencesRewindowed }),
    ...(outreach ? { outreach } : {}),
  };
}

export async function updateWorkspaceSettingsResource(context: AgentApiContext, payload: unknown) {
  const parsed = updateSettingsPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    throw new AgentApiOperationError("Invalid settings payload.", 400, parsed.error.flatten());
  }

  const { timeZone, appTheme, ...settingsInput } = parsed.data;
  // Drop keys sent explicitly as undefined/null-ish: updateWorkspaceSettings
  // merges over current settings, and Firestore rejects undefined values.
  const patch = Object.fromEntries(
    Object.entries(settingsInput).filter(([, value]) => value !== undefined),
  );
  if (!Object.keys(patch).length && !timeZone && !appTheme) {
    throw new AgentApiOperationError("Provide at least one setting to update.", 400);
  }
  // Rejected rather than stored: a bad zone would silently reinterpret every
  // send window and daily cap reset in the workspace.
  if (timeZone && !isValidTimeZone(timeZone)) {
    throw new AgentApiOperationError(
      'Unknown time zone. Use an IANA name such as "America/New_York".',
      400,
    );
  }

  const [settings] = await Promise.all([
    Object.keys(patch).length
      ? updateWorkspaceSettings(context.workspace.id, patch)
      : Promise.resolve(context.workspace.settings),
    timeZone ? updateWorkspaceTimezone(context.workspace.id, timeZone) : Promise.resolve(),
    appTheme
      ? updateOwnerAppTheme(context.workspace.ownerId || context.workspace.id, appTheme)
      : Promise.resolve(),
  ]);

  if (patch.backfeedEnabled === false) {
    const { undoBackfeed } = await import("./backfeed-run");
    // The tick's Backfeed phase retries an undo that fails here.
    await undoBackfeed(context.workspace.id).catch((error) => console.error("[backfeed] undo failed:", error));
  }

  return {
    settings,
    timeZone: resolveTimeZone(timeZone || context.workspace.timezone),
    ...(appTheme ? { appTheme } : {}),
  };
}

export async function listLeadResources(context: AgentApiContext, payload: unknown) {
  const parsed = listLeadsPayloadSchema.safeParse(payload || {});
  if (!parsed.success) {
    throw new AgentApiOperationError("Invalid leads payload.", 400, parsed.error.flatten());
  }

  const { groupId, query, minFitScore, outreachStatus, signal, sortBy, limit, offset } = parsed.data;
  const normalizedQuery = query?.toLocaleLowerCase();
  // No 500 cap: the Leads page loads every row, and agents need the same set.
  // Always filter into a new array before sorting a cached list.
  const rows: (LeadPreview & { summary?: string })[] = normalizedQuery
    ? await cachedSearchableLeads(context.workspace.id)
    : await cachedLeadPreviews(context.workspace.id);
  let leads = rows.filter((lead) => {
    if (groupId && !lead.groupIds?.includes(groupId)) return false;
    if (!normalizedQuery) return true;
    return [lead.name, lead.title, lead.company, lead.location, lead.summary]
      .some((value) => value?.toLocaleLowerCase().includes(normalizedQuery));
  });
  if (minFitScore !== undefined) leads = leads.filter((lead) => lead.fitScore >= minFitScore);
  if (outreachStatus) leads = leads.filter((lead) => lead.outreachStatus === outreachStatus);
  if (signal) leads = leads.filter((lead) => leadHasSignal(lead.signalType, signal));

  leads.sort((a, b) => {
    if (sortBy === "fit_score_asc") return a.fitScore - b.fitScore;
    if (sortBy === "newest") return b.createdAt.localeCompare(a.createdAt);
    if (sortBy === "oldest") return a.createdAt.localeCompare(b.createdAt);
    return b.fitScore - a.fitScore;
  });

  const page = await getLeadsByIds(
    context.workspace.id,
    leads.slice(offset, offset + limit).map((lead) => lead.id),
  );
  return {
    leads: page,
    totalMatched: leads.length,
    returned: page.length,
    offset,
  };
}

export async function getLeadResource(context: AgentApiContext, payload: unknown) {
  const parsed = getLeadPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    throw new AgentApiOperationError("Invalid lead payload.", 400, parsed.error.flatten());
  }
  const lead = await findLeadForWorkspace({
    workspaceId: context.workspace.id,
    leadId: parsed.data.leadId,
  });
  if (!lead) throw new AgentApiOperationError("Lead not found.", 404);
  const [outreach, messages] = await Promise.all([
    getLeadOutreach(context.workspace.id, lead.id),
    listLeadMessages(context.workspace.id, lead.id),
  ]);
  return { lead, outreach, messages };
}

export async function listConversationResources(context: AgentApiContext, payload: unknown) {
  const parsed = listConversationsPayloadSchema.safeParse(payload || {});
  if (!parsed.success) {
    throw new AgentApiOperationError("Invalid conversations payload.", 400, parsed.error.flatten());
  }

  const { limit, filter, query, offset } = parsed.data;
  const [recent, answered] = await Promise.all([
    listConversations(context.workspace.id, 500),
    listAnsweredConversations(context.workspace.id),
  ]);
  const conversations = withOlderReplies(recent, answered);
  const normalizedQuery = query?.toLocaleLowerCase();
  const filtered = conversations.filter((conversation) => {
    if (filter === "booked" && !conversationHasMeetingBooked(conversation)) return false;
    if (filter !== "all" && filter !== "booked" && conversationCategory(conversation) !== filter) {
      return false;
    }
    if (!normalizedQuery) return true;
    return (conversation.messages || []).some((message) =>
      [message.body, message.senderName].some((value) =>
        (value || "").toLocaleLowerCase().includes(normalizedQuery),
      ),
    );
  });

  const page = filtered.slice(offset, offset + limit);
  return {
    filter,
    conversations: page,
    totalMatched: filtered.length,
    returned: page.length,
    offset,
  };
}

const agentIdPayloadSchema = z.object({ agentId: z.string().trim().min(1) });

export const replyToLeadPayloadSchema = z.object({
  leadId: z.string().trim().min(1),
  message: z.string().trim().min(1).max(4000),
});

async function requireOwnedAgent(context: AgentApiContext, payload: unknown): Promise<Agent> {
  const parsed = agentIdPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    throw new AgentApiOperationError("Invalid agent payload.", 400, parsed.error.flatten());
  }
  const agent = await getAgent(context.workspace.id, parsed.data.agentId);
  if (!agent) throw new AgentApiOperationError("Agent not found.", 404);
  return agent;
}

// One agent as its own page shows it: what it is doing now, its results, its
// next send and any A/B test.
export async function getAgentResource(context: AgentApiContext, payload: unknown) {
  const agent = await requireOwnedAgent(context, payload);
  const { workspace } = context;
  const [statusFacts, data] = await Promise.all([
    loadAgentStatusFacts(workspace, agent),
    loadScheduledActionData(workspace.id, { agentId: agent.id }),
  ]);
  const { leads, campaigns, actions } = data;
  const enrollments = await enrollmentsBeforeTakeover(workspace.id, data.enrollments);
  const facts = statusFacts[agent.id];
  const nextAction = facts?.automationPaused ? undefined : nextQueuedAction(actions, Boolean(facts?.inviteLimitUntil));
  const nowMs = Date.now();
  const status =
    facts &&
    describeAgentStatus(
      {
        ...facts,
        hasLeads: facts.findsLeads ? leads.length > 0 : facts.hasLeads,
        nextSend: nextAction && { kind: sendKind(nextAction), at: nextAction.at },
        awaitingAcceptance: actions.filter((action) => action.awaitingConnection).length,
      },
      {
        // requireAgentApiContext already refused a lapsed plan.
        subscriptionActive: true,
        nowMs,
        formatAt: (iso) => formatStatusTime(iso, workspace.timezone, nowMs),
      },
    );
  const repliedLeadIds = new Set([
    ...leads.filter((lead) => leadStage(lead.outreachStatus) >= STAGE_REPLIED).map((lead) => lead.id),
    ...enrollments
      .filter((item) => enrollmentProgressStage(item.status, item.connectionSentAt) >= STAGE_REPLIED)
      .map((item) => item.leadId),
  ]);
  const abTests = campaigns
    .filter(
      (campaign) =>
        enrollments.some((item) => item.campaignId === campaign.id) &&
        campaign.steps.some((step) => step.type === "message" && stepHasVariant(step)),
    )
    .map((campaign) => ({
      campaign: campaign.name,
      ...buildAbResults(enrollments, campaign.id, repliedLeadIds),
    }));

  return {
    timeZone: resolveTimeZone(workspace.timezone),
    agent: { ...agent, ...agentOutreachSummary(agent, campaigns) },
    status: status ?? null,
    metrics: buildAgentMetrics([agent], leads, enrollments)[agent.id],
    nextAction: nextAction ?? null,
    queuedActions: actions.length,
    abTests,
  };
}

export async function pauseAgentResource(context: AgentApiContext, payload: unknown) {
  const agent = await requireOwnedAgent(context, payload);
  await pauseAgent(context.workspace.id, agent.id);
  return { ok: true, agentId: agent.id, status: "paused" };
}

export async function resumeAgentResource(context: AgentApiContext, payload: unknown) {
  const agent = await requireOwnedAgent(context, payload);
  await resumeAgent(context.workspace.id, agent.id);
  return { ok: true, agentId: agent.id, status: "active" };
}

export async function deleteAgentResource(context: AgentApiContext, payload: unknown) {
  const agent = await requireOwnedAgent(context, payload);
  await deleteAgent(context.workspace.id, agent.id);
  invalidateWorkspaceLists(context.workspace.id);
  return { ok: true, agentId: agent.id, deleted: true };
}

export async function listGroupResources(context: AgentApiContext) {
  return { groups: await listGroups(context.workspace.id) };
}

export async function listLinkedInAccountResources(context: AgentApiContext) {
  const accounts = await listLinkedInAccounts(context.workspace.id);
  return {
    linkedInAccounts: accounts.map((account) => ({
      id: account.id,
      accountId: account.accountId,
      displayName: account.displayName,
      status: account.status,
      createdAt: account.createdAt,
    })),
  };
}

export async function listActivityResources(context: AgentApiContext, payload: unknown) {
  const parsed = listActivityPayloadSchema.safeParse(payload || {});
  if (!parsed.success) {
    throw new AgentApiOperationError("Invalid activity payload.", 400, parsed.error.flatten());
  }

  return { activity: await listAutomationRuns(context.workspace.id, parsed.data.limit) };
}

// The Actions page feed: every outreach action already assigned a real send
// time by the planner, in send order. These are committed slots rather than
// "now + delay" estimates, so they can be reported to a user as exact times.
export async function listScheduledActionResources(
  context: AgentApiContext,
  payload: unknown,
) {
  const parsed = listScheduledActionsPayloadSchema.safeParse(payload || {});
  if (!parsed.success) {
    throw new AgentApiOperationError(
      "Invalid scheduled actions payload.",
      400,
      parsed.error.flatten(),
    );
  }

  const { agentId, limit, offset } = parsed.data;
  if (agentId && !(await getAgent(context.workspace.id, agentId))) {
    throw new AgentApiOperationError("Agent not found.", 404);
  }

  const actions = await listScheduledActions(context.workspace.id, { agentId });
  const page = actions.slice(offset, offset + limit);

  return {
    // Each `at` is a UTC instant the workspace reads in this zone.
    timeZone: resolveTimeZone(context.workspace.timezone),
    scheduledActions: page,
    totalScheduled: actions.length,
    returned: page.length,
    offset,
  };
}

export async function replyToLeadResource(context: AgentApiContext, payload: unknown) {
  const parsed = replyToLeadPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    throw new AgentApiOperationError("Invalid reply payload.", 400, parsed.error.flatten());
  }
  await sendReplyToLead(context.workspace, parsed.data.leadId, parsed.data.message);
  return { ok: true, leadId: parsed.data.leadId, sent: true };
}

// Continues a conversation that already exists in Omentir, from the campaign's
// LinkedIn account. Shared by the agent API and the /messages composer for
// threads that are not in the live LinkedIn inbox list.
export async function sendReplyToLead(
  workspace: AgentApiContext["workspace"],
  leadId: string,
  message: string,
  // Set by the /messages composer. A person typing a reply is not held to the
  // automation's spacing gate or daily cap; the send is still counted so
  // automation backs off. Agent API callers keep both limits.
  options: { manual?: boolean; viewerId?: string } = {},
) {
  const lead = await findLeadForWorkspace({ workspaceId: workspace.id, leadId });
  if (!lead) throw new AgentApiOperationError("Lead not found.", 404);

  const conversation = await getConversation(workspace.id, lead.id);
  if (!conversation?.messages?.length) {
    throw new AgentApiOperationError(
      "No existing conversation with this lead.",
      409,
    );
  }

  const campaign = conversation.campaignId
    ? await getCampaign(workspace.id, conversation.campaignId)
    : null;
  // Reply from the account that has been talking to this lead: under sender
  // rotation that is the enrollment's sender, not the campaign's first account.
  const enrollment = campaign
    ? await getCampaignEnrollment(workspace.id, `${campaign.id}-${lead.id}`)
    : null;
  const account = await getLinkedInAccountForWorkspace(
    workspace.id,
    campaign ? enrollmentSenderId(campaign, enrollment ?? {}) : undefined,
    { fallbackToDefault: true, viewerId: options.viewerId },
  );
  if (!account) {
    throw new AgentApiOperationError("No connected LinkedIn account.", 409);
  }

  if (options.manual) {
    await recordManualActionSlot(workspace.id, account.id);
  } else {
    if (
      !(await hasDailyQuotaRemaining(
        workspace.id,
        "messages",
        workspace.settings.dailyMessageLimit,
        workspace.timezone,
        account.id,
      ))
    ) {
      throw new AgentApiOperationError("Daily message limit reached. Try again tomorrow.", 429);
    }
    const nextSlotAllowedAt = await claimActionSlot(workspace.id, account.id);
    if (nextSlotAllowedAt) {
      throw new AgentApiOperationError(
        `This LinkedIn account can send again at ${nextSlotAllowedAt}.`,
        429,
      );
    }
  }

  const send = () =>
    sendLinkedInMessage({
      accountId: account.accountId,
      providerProfileId: lead.providerProfileId,
      linkedInUrl: lead.linkedInUrl,
      body: message,
      beforeSend: options.manual
        ? undefined
        : (providerProfileId) => refuseRepeatedReply(
            () => findLinkedInChatWithAttendee({ accountId: account.accountId, providerProfileId }),
            message,
          ),
    });
  const countSend = () =>
    consumeDailyQuota(
      workspace.id,
      "messages",
      workspace.settings.dailyMessageLimit,
      workspace.timezone,
      account.id,
    );
  let sendResult: Awaited<ReturnType<typeof send>>;
  if (options.manual) {
    sendResult = await send();
    // Count only after LinkedIn accepts so rejected sends don't burn the budget.
    await countSend();
  } else {
    sendResult = await sendAssistantReply(send, countSend);
  }
  await createConversationMessage({
    workspaceId: workspace.id,
    leadId: lead.id,
    campaignId: conversation.campaignId,
    analytics: {
      lead, accountId: account.id, campaign: campaign ?? undefined, enrollment: enrollment ?? undefined,
      source: options.manual ? "inbox" : "api", attachments: 0,
    },
    userId: workspace.id,
    senderName: "You",
    body: message,
    direction: "outbound",
    providerMessageId: sendResult.id,
  });
}

export async function callAgentTool(
  context: AgentApiContext,
  name: string,
  args: unknown,
) {
  if (name === "omentir_get_context") return getAgentWorkspaceContext(context);
  if (name === "omentir_list_workspaces") return listWorkspaceResources(context);
  if (name === "omentir_switch_workspace") return switchWorkspaceResource(context, args);
  if (name === "omentir_get_stats") return getWorkspaceStatsResource(context, args);
  if (name === "omentir_list_agents") return listAgentResources(context);
  if (name === "omentir_get_product_profile") return getProductProfileResource(context);
  if (name === "omentir_update_product_profile") return updateProductProfileResource(context, args);
  if (name === "omentir_create_agent") return createAgentResource(context, args);
  if (name === "omentir_update_agent") return updateAgentResource(context, args);
  if (name === "omentir_update_settings") return updateWorkspaceSettingsResource(context, args);
  if (name === "omentir_list_leads") return listLeadResources(context, args);
  if (name === "omentir_get_lead") return getLeadResource(context, args);
  if (name === "omentir_list_conversations") return listConversationResources(context, args);
  if (name === "omentir_list_groups") return listGroupResources(context);
  if (name === "omentir_list_linkedin_accounts") return listLinkedInAccountResources(context);
  if (name === "omentir_list_activity") return listActivityResources(context, args);
  if (name === "omentir_list_scheduled_actions")
    return listScheduledActionResources(context, args);
  if (name === "omentir_pause_agent") return pauseAgentResource(context, args);
  if (name === "omentir_resume_agent") return resumeAgentResource(context, args);
  if (name === "omentir_delete_agent") return deleteAgentResource(context, args);
  if (name === "omentir_reply_to_lead") return replyToLeadResource(context, args);
  if (name === "omentir_draft_agent_setup") return draftAgentSetupResource(context);
  if (name === "omentir_analyze_website") return analyzeWebsiteResource(context, args);
  if (name === "omentir_import_csv_leads") return importCsvLeadsResource(context, args);
  if (name === "omentir_export_leads") return exportLeadsResource(context, args);
  if (name === "omentir_delete_group") return deleteGroupResource(context, args);
  if (name === "omentir_run_scheduled_action_now") {
    return runScheduledActionNowResource(context, args);
  }
  if (name === "omentir_stop_lead_outreach") return stopLeadOutreachResource(context, args);
  if (name === "omentir_list_inbox") return listInboxResource(context, args);
  if (name === "omentir_get_chat_messages") return getChatMessagesResource(context, args);
  if (name === "omentir_reply_to_chat") return replyToChatResource(context, args);
  if (name === "omentir_complete_follow_up") return completeFollowUpResource(context, args);
  if (name === "omentir_get_agent") return getAgentResource(context, args);
  if (name === "omentir_edit_scheduled_message") return editScheduledMessageResource(context, args);
  if (name === "omentir_suggest_competitors") return suggestCompetitorsResource(context);
  if (name === "omentir_find_linkedin_search_leads") {
    return findLinkedInSearchLeadsResource(context, args);
  }
  if (name === "omentir_get_linkedin_health") return getLinkedInHealthResource(context);
  if (name === "omentir_get_chat_attachment") return getChatAttachmentResource(context, args);
  if (name === "omentir_list_restrictions") return listRestrictionsResource(context);
  if (name === "omentir_add_restrictions") return addRestrictionsResource(context, args);
  if (name === "omentir_remove_restriction") return removeRestrictionResource(context, args);
  if (name === "omentir_list_team") return listTeamResource(context);
  if (name === "omentir_invite_teammate") return inviteTeammateResource(context, args);
  if (name === "omentir_cancel_team_invite") return cancelTeamInviteResource(context, args);
  if (name === "omentir_remove_teammate") return removeTeammateResource(context, args);
  if (name === "omentir_create_workspace") return createWorkspaceResource(context, args);
  if (name === "omentir_delete_workspace") return deleteWorkspaceResource(context, args);
  if (name === "omentir_list_assistants") return listAssistantsResource(context);
  if (name === "omentir_disconnect_assistant") return disconnectAssistantResource(context, args);
  if (name === "omentir_update_profile_photo") return updateProfilePhotoResource(context, args);
  throw new AgentApiOperationError(`Unknown tool: ${name}`, 404);
}
