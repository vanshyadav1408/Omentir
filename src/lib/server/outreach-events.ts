import "server-only";

import { createHash } from "node:crypto";
import { isLocalMode } from "@/lib/runtime-mode";
import { reserveOutreachEvents } from "./backfeed-budget";
import { getDb } from "./firebase";
import { resolveLeadCountry, resolveLeadTimeZone } from "./lead-time-zone";
import { containsPricingDetails, isHotReply, isMeetingBooked, normalizeOwnerRequest } from "./reply-automation-policy";
import { zonedParts } from "./send-schedule";
import type { Agent, Campaign, CampaignEnrollment, ConversationMessage, Lead, MessageStyles, ProductProfile, ReplyIntent } from "./types";

export const OUTREACH_COLLECTION = "outreachEvents";

// Both the lead and enrollment document IDs can contain a LinkedIn profile slug.
function key(...parts: string[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function outreachLeadKey(workspaceId: string, leadId: string) {
  return key(workspaceId, "lead", leadId);
}

export function outreachEnrollmentKey(workspaceId: string, id: string) {
  return key(workspaceId, "enrollment", id);
}

export function outreachSenderKey(workspaceId: string, id: string) {
  return key(workspaceId, "sender", id);
}

export function outreachCampaignKey(workspaceId: string, id: string) {
  return key(workspaceId, "campaign", id);
}

export function outreachCampaignKeys(workspaceId: string, campaign: Campaign) {
  return {
    // Only a change of the copy sets draftRevision. updatedAt also moves when an
    // agent is renamed or gets another sender, which threw the evidence away.
    revisionKey: key(workspaceId, campaign.id, campaign.draftRevision || ""),
    toneKey: campaign.messageTone ? key(workspaceId, "tone", campaign.messageTone) : null,
    goal: campaign.campaignGoal ?? null,
    window: campaign.sendWindow ?? "always",
  };
}

export type MessageContext = {
  lead?: Lead;
  campaign?: Campaign;
  enrollment?: CampaignEnrollment;
  accountId?: string;
  profile?: ProductProfile | null;
  source?: "sequence_ai" | "sequence_edited" | "sequence_template" | "ai_reply" | "inbox" | "api" | "linkedin" | "inbound" | "manual" | "automation";
  variant?: "A" | "B";
  attachments?: number;
  runNow?: boolean;
  reusedDraft?: boolean;
  styles?: MessageStyles;
  providerCreatedAt?: string;
  ambiguousCampaign?: boolean;
};

export type OutreachInput = MessageContext & {
  workspaceId: string;
  leadId: string;
  campaignId?: string;
  agent?: Agent;
  at?: string;
  historical?: boolean;
  kind: "discovered" | "enrolled" | "invite" | "accepted" | "outbound" | "inbound" | "classified" | "decision" | "follow_up";
  messageId?: string;
  previous?: ConversationMessage[];
  body?: string;
  noteMode?: "ai" | "template" | "none" | "unknown";
  noteDropped?: boolean;
  result?: string;
  scheduledFor?: string;
  intent?: ReplyIntent;
  confidence?: number;
  ownerRequest?: string;
  handoff?: boolean;
  aiArmed?: boolean;
};

function job(title: string) {
  const seniority =
    /\b(co-?founder|founder|owner)\b/i.test(title) ? "Founder or owner"
    : /\b(chief|ceo|cto|cfo|coo|cro|cmo|cio|cpo|chro|ciso|president)\b/i.test(title) && !/vice president/i.test(title) ? "Executive"
    : /\b([se]?vp|vice president|head|director)\b/i.test(title) ? "VP, head or director"
    : /\b(manager|lead|supervisor)\b/i.test(title) ? "Manager or lead"
    : /\b(senior|sr|principal|staff)\b/i.test(title) ? "Senior"
    : /\b(intern|junior|jr|student)\b/i.test(title) ? "Early career" : "Unknown";
  const role =
    /\b(sales|revenue|cro|account executive|sdr|bdr|business development|partnerships)\b/i.test(title) ? "Sales"
    : /\b(marketing|growth|cmo|brand|seo|content|demand gen)\b/i.test(title) ? "Marketing"
    : /\b(engineer\w*|developer|software|cto|cio|technology|data|it|devops|security)\b/i.test(title) ? "Engineering and IT"
    : /\b(hr|talent|recruit\w*|human resources|people)\b/i.test(title) ? "People and hiring"
    : /\b(product|design\w*|ux|cpo)\b/i.test(title) ? "Product and design"
    : /\b(finance|financial|invest\w*|accounting|cfo)\b/i.test(title) ? "Finance"
    : /\b(operations|coo|supply chain|procurement|logistics)\b/i.test(title) ? "Operations"
    : /\b(customer|support|success)\b/i.test(title) ? "Customer success"
    : /\b(ceo|co-?founder|founder|owner|managing director)\b/i.test(title) ? "Company leadership"
    : title ? "Other" : "Unknown";
  return { seniority, role };
}

function secondsSince(at: string, earlier?: string) {
  const delta = Date.parse(at) - Date.parse(earlier || "");
  return delta >= 0 ? Math.floor(delta / 1000) : null;
}

function leadFeatures(lead: Lead, at: string) {
  const zone = resolveLeadTimeZone(lead.location);
  const local = zone ? zonedParts(zone, Date.parse(at)) : undefined;
  const reason = lead.leadReason || "";
  const imported = reason.startsWith("Imported by the user from ");
  return {
    ...job(lead.title || ""),
    country: resolveLeadCountry(lead.location),
    localHour: local?.hour ?? null,
    localDay: local?.weekday ?? null,
    sourceAgentKey: lead.sourceAgentId ? key(lead.workspaceId, "agent", lead.sourceAgentId) : null,
    companyKey: lead.company ? key(lead.workspaceId, "company", lead.company.trim().toLowerCase()) : null,
    titleKey: lead.title ? key(lead.workspaceId, "title", lead.title.trim().toLowerCase()) : null,
    signal: imported ? (/csv/i.test(reason) ? "csv" : "linkedin_import") : lead.signalType ?? null,
    signalAgeSec: secondsSince(at, lead.signalObservedAt),
    engagement: lead.engagementContext?.kind ?? null,
    activity: lead.linkedinActivitySource ?? null,
    activityAgeSec: secondsSince(at, lead.linkedinActivityAt),
    leadAgeSec: secondsSince(at, lead.createdAt),
    hasProfile: Boolean(lead.profileContext),
    profileAgeSec: secondsSince(at, lead.profileContext?.capturedAt),
    recentPostCount: lead.profileContext?.recentPosts?.length ?? null,
    experienceCount: lead.profileContext?.experience?.length ?? null,
    fit: imported ? null : lead.fitScore ?? null,
    intentScore: lead.intent?.score ?? null,
    strength: lead.intent?.strength ?? null,
    authority: lead.intent?.authority ?? null,
    freshness: lead.intent?.freshness ?? null,
    intentConfidence: lead.intent?.confidence ?? null,
  };
}

function textFeatures(body: string, lead?: Lead) {
  const text = body.trim().toLowerCase();
  const first = lead?.name?.trim().split(/\s+/)[0]?.toLowerCase();
  return {
    characters: Array.from(text).length,
    words: text ? text.split(/\s+/).length : 0,
    lines: text ? text.split(/\n+/).length : 0,
    questions: text.match(/[?？]/g)?.length ?? 0,
    links: text.match(/\b(?:https?:\/\/|www\.)/g)?.length ?? 0,
    mentionsMeeting: /\b(call|meet|meeting|demo|calendar|book|schedule|chat|calendly)\b/.test(text),
    mentionsPrice: containsPricingDetails(text),
    mentionsFirstName: first ? text.split(/[^\p{L}\p{M}'-]+/u).includes(first) : null,
    mentionsCompany: lead?.company ? text.includes(lead.company.toLowerCase()) : null,
    hasNumber: /\d/.test(text),
    hasEmoji: /\p{Extended_Pictographic}/u.test(text),
  };
}

// Explicit projection only. Never spread a stored lead, conversation, error or prompt into analytics.
export function buildOutreachEvent(input: OutreachInput) {
  const { workspaceId, leadId, kind, lead, enrollment, campaign, profile, agent } = input;
  const recordedAt = input.at || new Date().toISOString();
  const providerTime = Date.parse(input.providerCreatedAt || "");
  const at = Number.isFinite(providerTime) && providerTime <= Date.parse(recordedAt)
    ? new Date(providerTime).toISOString() : recordedAt;
  const leadKey = outreachLeadKey(workspaceId, leadId);
  const enrollmentKey = enrollment ? outreachEnrollmentKey(workspaceId, enrollment.id) : null;
  const campaignId = campaign?.id || input.campaignId || enrollment?.campaignId;
  const sender = input.accountId || enrollment?.linkedInAccountId || campaign?.linkedInAccountId;
  const messageKey = (id: string) => key(leadKey, "message", id);
  const previous = (input.previous || []).filter((m) => Date.parse(m.createdAt) <= Date.parse(at));
  const outbound = previous.findLast((m) => m.direction === "outbound");
  const inbound = previous.findLast((m) => m.direction === "inbound");
  const step = campaign?.steps[enrollment?.currentStepIndex ?? 0];
  const template = step?.type === "message"
    ? (input.variant === "B" ? step.variantTemplate : step.messageTemplate) : undefined;
  const identity = input.messageId || (kind === "decision"
    ? JSON.stringify([enrollmentKey, enrollment?.currentStepIndex, enrollment?.nextActionAt, input.result, input.runNow])
    : kind === "follow_up" ? at : enrollmentKey || leadKey);
  const event = {
    version: 1, kind, at, workspaceId, leadKey, enrollmentKey,
    historical: Boolean(input.historical),
    campaignKey: campaignId && !input.ambiguousCampaign ? outreachCampaignKey(workspaceId, campaignId) : null,
    senderKey: sender ? outreachSenderKey(workspaceId, sender) : null,
    messageKey: input.messageId ? messageKey(input.messageId) : null,
    ...(lead && lead.id === leadId && lead.workspaceId === workspaceId ? leadFeatures(lead, at) : {}),
    ...(agent && { mode: agent.mode, leadsOnly: Boolean(agent.leadsOnly) }),
    ...(enrollment && !input.historical && {
      step: enrollment.currentStepIndex,
      retries: enrollment.retryCount ?? 0,
      status: enrollment.status,
      ageSec: secondsSince(at, enrollment.createdAt),
      overdueSec: secondsSince(at, enrollment.nextActionAt),
      sinceInviteSec: secondsSince(at, enrollment.connectionSentAt),
    }),
    ...(campaign && {
      ...outreachCampaignKeys(workspaceId, campaign),
      handling: campaign.replyHandling ?? "ai",
      customRules: campaign.writingRulesEnabled !== false && Boolean(campaign.writingInstructions?.trim() ||
        (input.source === "ai_reply" ? campaign.replyWritingRules : step && step.type !== "wait" && step.writingRules)),
      bookingLink: Boolean(campaign.bookingLink || profile?.schedulingLink),
      rotating: (campaign.senderAccountIds?.length ?? 0) > 1,
      stepCount: campaign.steps.length,
      stepType: step?.type ?? null,
    }),
    ...(profile && {
      hasPricing: Boolean(profile.pricingDetails),
      hasSocialProof: Boolean(profile.socialProof?.length),
      hasUseCases: Boolean(profile.useCases?.length),
    }),
    ...(input.scheduledFor && { waitSec: secondsSince(input.scheduledFor, at) }),
    ...(input.runNow !== undefined && { runNow: input.runNow }),
    ...(input.result && { result: input.result }),
    ...(input.body !== undefined && textFeatures(input.body, lead)),
    ...(kind === "invite" && { noteMode: input.noteMode ?? "unknown", noteDropped: input.noteDropped ?? null }),
    ...((kind === "inbound" || kind === "outbound") && {
      source: input.source ?? null,
      attachments: input.attachments ?? null,
      variant: input.variant ?? null,
      reusedDraft: input.reusedDraft ?? null,
      styles: input.styles ?? null,
      templateKey: template && input.source === "sequence_template" ? key(workspaceId, "template", template) : null,
      ambiguousCampaign: Boolean(input.ambiguousCampaign),
      syncLagSec: input.providerCreatedAt ? secondsSince(recordedAt, at) : null,
      previousOutboundKey: outbound ? messageKey(outbound.id) : null,
      previousInboundKey: inbound ? messageKey(inbound.id) : null,
      secondsAfterOutbound: secondsSince(at, outbound?.createdAt),
      secondsAfterInbound: secondsSince(at, inbound?.createdAt),
      priorSends: input.previous ? previous.filter((m) => m.direction === "outbound").length : null,
      priorReplies: input.previous ? previous.filter((m) => m.direction === "inbound").length : null,
    }),
    ...(kind === "classified" && {
      replyIntent: input.intent ?? null,
      confidence: input.confidence ?? null,
      interested: isHotReply(input.intent, input.confidence),
      inferredBooking: isMeetingBooked(input.intent, input.confidence),
      ownerRequest: input.ownerRequest === undefined ? null : Boolean(normalizeOwnerRequest(input.ownerRequest)),
      handoff: input.handoff ?? null,
      aiArmed: input.aiArmed ?? null,
    }),
  };
  return { id: key(leadKey, kind, identity), event };
}

export type OutreachEvent = ReturnType<typeof buildOutreachEvent>["event"];

export const MESSAGE_DAYS = 7;

function within(start: OutreachEvent, next: OutreachEvent, days: number) {
  const delay = Date.parse(next.at) - Date.parse(start.at);
  return delay >= 0 && delay <= days * 86_400_000;
}

export function sameSender(a: OutreachEvent, b: OutreachEvent) {
  return !a.senderKey || !b.senderKey || a.senderKey === b.senderKey;
}

// Keep the report and Backfeed on the same attribution rules. A later
// message or a different sender must not inherit credit for a reply.
export function outreachTimeline(events: OutreachEvent[]) {
  const labels = new Map<string, OutreachEvent>();
  const timeline = new Map<string, OutreachEvent[]>();
  const modes = new Map<string, OutreachEvent["mode"]>();
  for (const event of events) {
    if (event.kind === "classified" && event.messageKey) {
      labels.set(event.messageKey, event);
      continue;
    }
    if (event.mode && event.sourceAgentKey) modes.set(event.sourceAgentKey, event.mode);
    const lead = timeline.get(event.leadKey) ?? [];
    lead.push(event);
    timeline.set(event.leadKey, lead);
  }
  const replies = new Map<string, OutreachEvent[]>();
  for (const lead of timeline.values()) {
    lead.sort((a, b) => a.at.localeCompare(b.at));
    let lastSend: OutreachEvent | undefined;
    for (const event of lead) {
      if (event.kind === "outbound") lastSend = event;
      if (event.kind !== "inbound") continue;
      // Native LinkedIn and file-only sends have no entry in the text transcript.
      const outsideTranscript = lastSend?.source === "linkedin" || (lastSend?.attachments && !lastSend.characters);
      const target = lastSend && outsideTranscript && sameSender(lastSend, event)
        ? lastSend.messageKey : event.previousOutboundKey;
      if (!target) continue;
      const group = replies.get(target) ?? [];
      group.push(event);
      replies.set(target, group);
    }
  }

  const following = (e: OutreachEvent, days: number) =>
    (timeline.get(e.leadKey) ?? []).filter((next) => within(e, next, days));
  const matching = (e: OutreachEvent, days: number) =>
    (replies.get(e.messageKey || "") ?? []).filter((r) => sameSender(e, r) && within(e, r, days));
  const labelFor = (e: OutreachEvent) => labels.get(e.messageKey || "");
  return { modes, following, matching, labelFor };
}

// The last decision recorded per enrollment in this process. The tick retries a
// held row again and again: only a new reason or a new step is worth an event.
const lastDecision = new Map<string, string>();
const MAX_REMEMBERED_DECISIONS = 50_000;

// Analytics cannot turn a successful LinkedIn send into a retry. Single events
// use create so duplicate sweeps cannot move the original acceptance timestamp.
export async function recordOutreach(input: OutreachInput | OutreachInput[]) {
  if (isLocalMode() || (process.env.NODE_ENV !== "production" && !process.env.FIRESTORE_EMULATOR_HOST)) return;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const repeatable = !Array.isArray(input) && input.kind === "decision" && !input.runNow && input.enrollment
    ? { row: `${input.workspaceId}/${input.enrollment.id}`, decision: `${input.enrollment.currentStepIndex}/${input.result}` }
    : undefined;
  // Checked before the allowance: a repeat must not spend a credit either.
  if (repeatable && lastDecision.get(repeatable.row) === repeatable.decision) return;
  const remember = () => {
    if (!repeatable) return;
    if (lastDecision.size >= MAX_REMEMBERED_DECISIONS) lastDecision.clear();
    lastDecision.set(repeatable.row, repeatable.decision);
  };
  try {
    const db = getDb();
    const events = db.collection(OUTREACH_COLLECTION);
    const write = async () => {
      if (!(await reserveOutreachEvents(Array.isArray(input) ? input.length : 1))) return;
      if (Array.isArray(input)) {
        const batch = db.batch();
        for (const item of input) {
          const { id, event } = buildOutreachEvent(item);
          batch.set(events.doc(id), event);
        }
        await batch.commit();
      } else {
        // The inbox composer only has a lead ID. Keep this lookup inside the
        // same failure boundary and never inspect unrelated personal chats.
        let lead = input.lead;
        if (!lead && input.kind === "outbound" && (input.source === "inbox" || input.source === "api")) {
          if (!input.leadId || input.leadId.includes("/")) return;
          lead = (await db.collection("leads").doc(input.leadId).get()).data() as Lead | undefined;
          if (!lead || lead.workspaceId !== input.workspaceId) return;
        }
        const { id, event } = buildOutreachEvent({ ...input, lead });
        await events.doc(id).create(event);
        remember();
      }
    };
    await Promise.race([write(), new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("timeout")), 1500);
    })]);
  } catch (error) {
    const code = (error as { code?: number })?.code;
    if (code === 6) remember();
    else console.warn("[outreach] event write failed", Array.isArray(input) ? "batch" : input.kind, code ?? "unknown");
  } finally {
    clearTimeout(timeout);
  }
}
