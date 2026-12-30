import type { AppTheme } from "@/lib/app-theme";
import type { IntentSignalTrigger, WebSignalTrigger } from "@/lib/intent-signals";

export type WorkspaceSettings = {
  dailyInviteLimit: number;
  dailyMessageLimit: number;
  firstMessageDelayMinutes: number;
  aiFollowUpEnabled: boolean;
  aiFollowUpDelayMinutes: number;
  // Daily outreach summary email. Off until the workspace turns it on.
  // Requires an active subscription. Cancel and expiry turn it back off.
  dailyDigestEmailEnabled: boolean;
  // Local clock hour (0-23) in the workspace time zone.
  dailyDigestHour: number;
  // Withdraw LinkedIn invitations still pending after this many days. Unset
  // means 28 (on for every workspace by default); 0 is off. Withdrawing cannot
  // be undone and LinkedIn blocks re-inviting the person for about three weeks.
  inviteWithdrawAfterDays?: number;
  // The Settings outreach switch. True stops every automated invite, message
  // and AI reply for the workspace, whatever its agents and campaigns say.
  // Lead finding and reply syncing keep running. Unset means outreach is on.
  outreachPaused?: boolean;
  // Backfeed uses invite acceptances and message outcomes to guide whom lead
  // finders look for, invite order, new AI drafts and follow-up times. On by
  // default.
  backfeedEnabled?: boolean;
};

type SavedCancelOffer = { price: string; fullPrice?: string; renewsAt: string; usedAt: string };

export type WorkspaceBilling = {
  provider: "manual" | "whop" | "appsumo";
  // "startup" is retired but still held by existing workspaces. Enterprise is
  // sales-assisted. "lifetime" is a one-time purchase: the retired Whop plan,
  // or an AppSumo license (provider "appsumo", limits set by appsumoTier).
  plan: "solo" | "lifetime" | "startup" | "enterprise";
  status:
    | "pending"
    | "active"
    | "bypassed"
    | "approval_pending"
    | "suspended"
    | "cancelled"
    | "expired";
  payerEmail?: string;
  currentPeriodEnd?: string;
  // Extra LinkedIn accounts on top of the one included with the plan. Billed
  // as a separate Whop membership so cancelling seats never cancels Pro.
  extraLinkedInSeats?: number;
  seatMembershipId?: string;
  extraSeatMonthlyUsd?: number;
  // AppSumo license behind this workspace. Both count only while provider is
  // "appsumo": billing writes merge, so they can outlive a later Whop plan.
  // The key changes on every upgrade or downgrade.
  appsumoLicenseKey?: string;
  appsumoTier?: number;
  // The one discount this account took instead of cancelling. Its presence
  // means the offer is used up. Billing writes merge, so it survives them.
  cancelOffer?: SavedCancelOffer & { membershipId?: string };
  // The plan being discounted. This blocks a second acceptance while Whop
  // applies the code, without showing an unconfirmed price in Settings.
  cancelOfferPending?: string;
  // Seats renew separately. Replacing them must not carry a discounted
  // invoice over to a different seat membership.
  seatCancelOffer?: SavedCancelOffer & { membershipId: string; monthlyUsd: number };
  updatedAt: string;
};

export type WorkspaceOnboarding = {
  source: string;
  role: string;
  companySize: string;
  goal: string;
  updatedAt: string;
};

export type Workspace = {
  id: string;
  ownerId: string;
  name: string;
  // Favicon of the workspace landing page. Shown as the workspace avatar.
  faviconUrl?: string;
  notificationEmail?: string;
  // IANA timezone (e.g. "America/New_York") used for local-time features like
  // the daily digest send hour. Unset means UTC.
  timezone?: string;
  // Self-hosted only. Hosted profile photos live on the Clerk user.
  ownerImageUrl?: string;
  // Personal preference, read from the signed-in user's original workspace.
  ownerAppTheme?: AppTheme;
  billing?: WorkspaceBilling;
  onboarding?: WorkspaceOnboarding;
  createdAt: string;
  updatedAt: string;
  settings: WorkspaceSettings;
};

// Someone the owner invited into one workspace. Signs in with their own
// Omentir login; the document id is `${workspaceId}__${userId}`.
export type WorkspaceMember = {
  id: string;
  workspaceId: string;
  ownerId: string;
  userId: string;
  // The verified address the invite was accepted with, lowercased.
  email: string;
  inviteId: string;
  createdAt: string;
  updatedAt: string;
};

// The document id is the invite token. It is not a secret on its own: only a
// login with a verified address matching `email` can accept it.
export type WorkspaceInvite = {
  id: string;
  workspaceId: string;
  ownerId: string;
  email: string;
  invitedByUserId: string;
  status: "pending" | "accepted" | "revoked";
  expiresAt: string;
  acceptedByUserId?: string;
  acceptedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type AgentApiKey = {
  id: string;
  workspaceId: string;
  label: string;
  tokenHash: string;
  tokenPrefix: string;
  status: "active" | "revoked";
  lastUsedAt?: string;
  createdAt: string;
  updatedAt: string;
};

/**
 * A client registered through OAuth dynamic client registration (RFC 7591).
 * Hosted AI apps (Claude, ChatGPT, Grok) register themselves on first connect,
 * so there is nothing for a user to configure by hand.
 */
export type OAuthClient = {
  id: string;
  clientName: string;
  redirectUris: string[];
  createdAt: string;
};

/**
 * A pending authorization code. The document id is the SHA-256 of the code, so
 * a database leak never yields a usable code. Single-use and short-lived.
 */
export type OAuthAuthorizationCode = {
  id: string;
  clientId: string;
  workspaceId: string;
  redirectUri: string;
  codeChallenge: string;
  expiresAt: string;
  createdAt: string;
};

export type ProductProfile = {
  id: string;
  workspaceId: string;
  websiteUrl: string;
  description: string;
  companyName: string;
  industry: string;
  companySize: string;
  painPointsText: string;
  // Plain-language pricing facts the AI may quote when a lead asks. Free text
  // supports monthly, annual, usage-based, and custom pricing without forcing
  // every product into one numeric field.
  pricingDetails?: string;
  // Workspace demo booking link. Agents running until booking fetch this
  // when the campaign has no override.
  schedulingLink?: string;
  keyFeatures: string[];
  socialProof: string[];
  linkedInCompanyPage: string;
  targetBuyers: string[];
  buyerTitles: string[];
  // The concrete jobs people hire this product to do. Buyer titles are derived
  // from these rather than guessed from the industry, so discovery works the
  // same way for a warehouse tool as for a sales tool.
  useCases?: string[];
  // Words that show up inside the job titles of people who perform those use
  // cases ("dispatcher", "paralegal", "colorist"). Feeds the title matcher so it
  // recognizes a domain nobody hardcoded a synonym list for.
  roleVocabulary?: string[];
  industries: string[];
  companySizes: string[];
  painPoints: string[];
  keywords: string[];
  preferredLocations: string[];
  averageTicketSize?: number;
  createdAt: string;
  updatedAt: string;
};

export type AgentSignalSources = {
  competitorUrls: string[];
  founderUrls: string[];
  keywords: string[];
  // Intent signals this agent looks for. Set only on agents created as signal
  // agents: with none, an agent searches by title and keyword as before.
  triggers?: IntentSignalTrigger[];
  // Roles a company must be hiring for, for the hiring signal.
  hiringRoles?: string[];
};

export type PeopleEngineCursor = {
  sourceKey: string;
  updatedAt: string;
};

export type LinkedInAccount = {
  id: string;
  workspaceId: string;
  // "own": Omentir's own LinkedIn client (accountId starts with own_).
  provider: "unipile" | "own";
  retiredUnipileAccountIds?: string[];
  accountId: string;
  displayName: string;
  avatarUrl?: string;
  status: "connected" | "disconnected" | "error";
  // Clerk user who connected it. A teammate's LinkedIn is disconnected when
  // they leave or are removed, so the owner cannot keep sending as them.
  connectedByUserId?: string;
  createdAt: string;
  updatedAt: string;
};

export type Agent = {
  id: string;
  workspaceId: string;
  name: string;
  linkedInAccountId?: string;
  // steal_customers: finds people who comment under competitor posts and runs
  // AI outreach with that post+comment context. Not a cold title search agent.
  mode: "prompt" | "filters" | "signals" | "outreach" | "steal_customers";
  prompt: string;
  filters: {
    titles: string[];
    industries: string[];
    locations: string[];
    keywords: string[];
  };
  signalSources?: AgentSignalSources;
  peopleEngineCursor?: PeopleEngineCursor;
  // Legacy: hour of the local day (0-23, workspace timezone) this agent runs
  // lead discovery, from back when setup asked for one. Agents created since
  // then carry runAnchorAt instead and never set this. Kept so existing agents
  // keep discovering at the hour their owner chose - nothing writes it anymore.
  runAtHour?: number;
  // The instant the agent was created. Discovery runs immediately at setup and
  // then daily at this wall-clock time in the workspace's zone. Unset on agents
  // predating this, which fall back to runAtHour.
  runAnchorAt?: string;
  // The user chose the leads-only flow: this agent finds leads and stops. It
  // has no campaign by design, which is otherwise indistinguishable from a
  // half-finished full setup, so nothing may attach outreach to its group
  // without the user asking. Unset on agents created before this existed and
  // on full find-plus-outreach agents.
  leadsOnly?: boolean;
  // Rewritten by every search. A failed lookup or score is not an empty result.
  searchProblem?: "limited" | "paused" | "empty" | "failed" | "scoring";
  // Watched competitor links LinkedIn has no page for. Rewritten by every run.
  deadLinks?: string[];
  targetGroupId: string;
  targetGroupName: string;
  status: "active" | "paused" | "running" | "error";
  lastRunAt?: string;
  runStartedAt?: string;
  nextRunAt: string;
  createdAt: string;
  updatedAt: string;
};

export type Group = {
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  leadCount: number;
  createdAt: string;
  updatedAt: string;
};

// Minimal lead shape for agent metrics: only the fields needed to map a lead
// to its source agent, so pages can avoid pulling full lead documents.
export type LeadAgentRef = {
  id: string;
  sourceAgentId?: string;
  outreachStatus?: Lead["outreachStatus"];
};

export type LinkedInProfileContext = {
  about: string;
  experience: string[];
  education: string[];
  skills: string[];
  certifications: string[];
  projects: string[];
  volunteering: string[];
  languages: string[];
  recentPosts: string[];
  capturedAt: string;
};

// Post + comment (or reaction) that surfaced this lead from competitor/founder
// content. Kept separate from signalText so outreach and the leads UI can show
// both the prospect's words and the post they engaged with.
export type LeadEngagementContext = {
  postText: string;
  postUrl: string;
  commentText?: string;
  commentUrl?: string;
  sourceLabel: string;
  kind: "comment" | "reaction";
};

export type LeadIntent = {
  score: number;
  strength: number;
  authority: number;
  freshness: number;
  confidence: number;
  evidence: string;
};

export type Lead = {
  id: string;
  workspaceId: string;
  groupIds: string[];
  linkedInUrl: string;
  providerProfileId?: string;
  avatarUrl?: string;
  name: string;
  title: string;
  company: string;
  location: string;
  summary: string;
  profileContext?: LinkedInProfileContext;
  fitScore: number;
  intent?: LeadIntent;
  scoreReasons: string[];
  signalType?: LeadSignalType;
  signalSource?: string;
  signalText?: string;
  signalUrl?: string;
  signalObservedAt?: string;
  leadReason?: string;
  engagementContext?: LeadEngagementContext;
  // When discovery has direct recent activity evidence, these fields keep it
  // auditable without misusing signalObservedAt, which may only be search time.
  linkedinActivityAt?: string;
  linkedinActivitySource?: "post" | "comment" | "reaction";
  sourceAgentId?: string;
  outreachStatus:
    | "new"
    | "invited"
    | "connected"
    | "messaged"
    | "replied"
    | "declined"
    | "stopped";
  createdAt: string;
  updatedAt: string;
};

export type LeadPreview = Pick<
  Lead,
  | "id"
  | "groupIds"
  | "linkedInUrl"
  | "avatarUrl"
  | "name"
  | "title"
  | "company"
  | "location"
  | "fitScore"
  | "intent"
  | "signalType"
  | "signalText"
  | "signalUrl"
  | "signalObservedAt"
  | "leadReason"
  | "engagementContext"
  | "sourceAgentId"
  | "outreachStatus"
  | "createdAt"
  | "updatedAt"
>;

export type LeadSignalType =
  | "post_comment"
  | "post_reaction"
  | "keyword_search"
  | "profile_search"
  // Intent signals found on the web (src/lib/intent-signals.ts).
  | WebSignalTrigger;

export type LeadSignal = {
  id: string;
  workspaceId: string;
  agentId: string;
  groupId: string;
  personKey: string;
  linkedInUrl: string;
  providerProfileId?: string;
  personName: string;
  personTitle: string;
  personCompany: string;
  signalType: LeadSignalType;
  signalSource: string;
  signalText: string;
  signalUrl: string;
  signalObservedAt: string;
  leadReason: string;
  leadId?: string;
  fitScore?: number;
  promotedToLead: boolean;
  createdAt: string;
  updatedAt: string;
};

// Restriction entry: a person (by LinkedIn profile id), a company (by name) or
// a country (by profile location) that outreach must never contact. Matching
// lives in lib/exclusions.ts.
export type ExclusionEntry = {
  id: string;
  workspaceId: string;
  kind: "profile" | "company" | "country";
  value: string;
  key: string;
  createdAt: string;
};

// How Backfeed had an AI message written (backfeed-messages.ts), so its answer
// can be counted for that style. False means the usual brief.
export type MessageStyles = {
  // 1 for the first message of the sequence.
  message: number;
  short: boolean;
  question: boolean;
};

export type WritingRules = {
  writingInstructions?: string;
  exampleMessages?: string[];
  bannedPhrases?: string[];
  requireClosingQuestion?: boolean;
};

export type CampaignStep =
  | {
      id: string;
      type: "connect";
      includeNote: boolean;
      noteTemplate: string;
      // AI outreach: the model writes a note for each lead at send time instead
      // of rendering noteTemplate. Unset means a bare invite on AI steps.
      aiNote?: boolean;
      requireNote?: boolean;
      writingRules?: WritingRules;
    }
  | {
      id: string;
      type: "wait";
      delayMinutes: number;
    }
  | {
      id: string;
      type: "message";
      messageTemplate: string;
      writingRules?: WritingRules;
      // A/B test: half the leads (picked by abVariantFor) get this text
      // instead of messageTemplate. Empty or unset means no test on this step.
      variantTemplate?: string;
    };

// When this campaign is allowed to send, interpreted in each LEAD's local
// timezone (resolved from their profile location; the workspace's zone is the
// fallback for leads we can't place). The window protects the recipient's
// evening, so it is read on the recipient's clock - daily caps and per-account
// spacing stay on the workspace's, since those protect the sending account.
// "always" is the historical behaviour (24/7, including 3am Sunday);
// "business" is Mon-Fri 09:00-18:00; "extended" is every day 07:00-22:00.
// Campaigns sharing a LinkedIn account may disagree - each action is checked
// against its own campaign's window, so no arbitration is needed.
export type SendWindow = "always" | "business" | "extended";

export type CampaignReplyHandling =
  | "ai"
  | "handoff"
  | "ai_until_interest"
  | "ai_until_booked";

export type Campaign = {
  id: string;
  workspaceId: string;
  name: string;
  // The sending account, or the first of senderAccountIds when rotating.
  linkedInAccountId?: string;
  // Sender rotation: two or more accounts this campaign spreads new leads
  // across (see lib/sender-rotation.ts). Unset or one entry means no rotation.
  senderAccountIds?: string[];
  groupId: string;
  status: "draft" | "active" | "paused";
  steps: CampaignStep[];
  // Unset means "always", so campaigns created before this field keep their
  // existing round-the-clock behaviour until the user picks a window.
  sendWindow?: SendWindow;
  // Who owns the conversation once a lead replies. Legacy "ai" behaves like
  // ai_until_interest. Handoff stops after the first reply; ai_until_interest
  // stops at qualified interest; ai_until_booked continues until confirmation.
  replyHandling?: CampaignReplyHandling;
  // Optional per-campaign override for ai_until_booked. When empty, reply
  // automation uses ProductProfile.schedulingLink (My Product demo booking link).
  bookingLink?: string;
  // Only consulted on "handoff" campaigns, where the user owns the conversation
  // from the first reply. Unset means "email me" so campaigns created before
  // this field keep notifying; false is the manual user who watches LinkedIn
  // themselves and does not want an email for every reply.
  notifyOnReply?: boolean;
  // The user's intent captured at campaign creation - what the sequence should
  // achieve and how it should sound. Fed into every AI message prompt.
  campaignGoal?: "warm" | "demo";
  messageTone?: string;
  // The owner's rules for AI-written text. Beat tone and style, not hard limits.
  writingInstructions?: string;
  writingRulesEnabled?: boolean;
  replyWritingRules?: WritingRules;
  // A preview still being generated during an edit can finish after the old drafts were cleared.
  draftRevision?: string;
  // Unset means existing connections are messaged without an invite.
  skipExistingConnections?: boolean;
  createdAt: string;
  updatedAt: string;
};

export type CampaignEnrollment = {
  id: string;
  workspaceId: string;
  campaignId: string;
  leadId: string;
  // The LinkedIn account this lead's sequence sends from, picked once at
  // enrollment so the invite and every message come from the same person.
  // Unset on enrollments from before sender rotation: they use the campaign's
  // linkedInAccountId.
  linkedInAccountId?: string;
  status:
    | "queued"
    | "connection_sent"
    | "connected"
    | "message_sent"
    | "reply_received"
    | "replied"
    | "stopped"
    | "error";
  currentStepIndex: number;
  nextActionAt: string;
  // Set when the tick parked this enrollment only because its campaign was
  // paused - marks it safe to wake immediately on resume without disturbing
  // enrollments whose nextActionAt is a real wait-step / pacing schedule.
  pausedDeferredAt?: string;
  // Set when the tick parked this invite until its LinkedIn account's invite
  // breaker ends. clearInviteCooldown wakes these if the breaker lifts early.
  inviteCooldownParkedAt?: string;
  lastError?: string;
  // The lead's message that ended the AI's part. Two in a row can mean the same,
  // so lastError alone cannot tell which one it was.
  endedByReplyId?: string;
  retryCount?: number;
  connectionSentAt?: string;
  // The note the invite actually carried. Re-rendering the template later
  // gives different text once the template or the lead's title/company change.
  connectionNote?: string;
  // Stopped at the give-up date with the invite still unanswered. The lead can
  // still accept later, so the acceptance sweep keeps looking for these.
  inviteExpired?: boolean;
  // When the acceptance sweep last opened this lead's profile because the invite
  // had vanished, and did not find them connected. Older than connectionSentAt,
  // it was about an earlier invite and counts for nothing.
  acceptanceCheckedAt?: string;
  // AI message drafted ahead of time (when the preceding wait step starts) so
  // the Actions page can show exactly what will be sent; the send path reuses
  // it when stepIndex still matches, then clears it.
  nextMessageDraft?: {
    rulesReviewed?: boolean;
    draftRevision?: string;
    senderAccountId?: string;
    styles?: MessageStyles;
    stepIndex: number;
    body: string;
    createdAt: string;
  };
  // Messages the user wrote for this lead on /leads or /actions, keyed by
  // campaign step id. Sent verbatim in place of the step's template or AI draft.
  messageEdits?: Record<string, string>;
  // Set once a step with an A/B variant actually sends this lead its A or B
  // text. Leads who never reached such a step stay out of the comparison.
  abVariant?: "A" | "B";
  // A send that was started and not yet recorded. It stays when LinkedIn's
  // answer is lost, until the tick has looked up whether it went out. body is
  // the message text, which is how the chat shows that.
  pendingAction?: {
    quotaId?: string;
    kind: "connection" | "message" | "reply";
    stepIndex: number;
    startedAt: string;
    body?: string;
    // The lead's message an AI reply answers.
    answeredId?: string;
  };
  // Set when Backfeed traded this waiting invite's slot. from is the slot the
  // row held before Backfeed moved it, to the one Backfeed gave it, and sender
  // the LinkedIn account whose line both slots are on. The row still holds a
  // Backfeed slot only while nextActionAt equals to: any other writer of
  // nextActionAt wins, and the undo leaves such a row's time alone.
  backfeed?: { from: string; to: string; sender: string; at: string };
  // The slot this invite held before Backfeed moved it for the first time. It
  // outlives the marker above, a re-plan by the tick and an undo, so the limit
  // on how far a lead may be moved back cannot start over.
  backfeedFirstSlot?: string;
  createdAt: string;
  updatedAt: string;
};

export type CampaignEnrollmentPreview = Pick<
  CampaignEnrollment,
  | "id"
  | "workspaceId"
  | "campaignId"
  | "leadId"
  | "status"
  | "lastError"
  | "connectionSentAt"
  | "abVariant"
  | "linkedInAccountId"
  | "createdAt"
  | "updatedAt"
>;

export type ConversationMessage = {
  id: string;
  outboundSource?: "automation" | "manual";
  direction: "inbound" | "outbound";
  senderName: string;
  body: string;
  createdAt: string;
};

// Intent of the lead's latest inbound message - drives AI reply branch and the
// interested-lead email. Classified once when the reply is stored.
export type ReplyIntent =
  | "hot"
  | "meeting_booked"
  | "warm"
  | "question"
  | "neutral"
  | "not_now"
  | "negative"
  | "ooo";

export type Conversation = {
  id: string;
  workspaceId: string;
  leadId: string;
  campaignId?: string;
  userId: string;
  status: "open" | "closed";
  messages: ConversationMessage[];
  // Latest classified intent (overwritten on each new inbound reply).
  replyIntent?: ReplyIntent;
  replyIntentReason?: string;
  replyIntentConfidence?: number;
  replyIntentNextStepHint?: string;
  // What the latest reply asked for that a text message can't deliver (a PDF,
  // a demo video, an email). Empty when it asked for nothing like that. The
  // owner is emailed about it, and only then may the AI reply say "I'll send it".
  replyOwnerRequest?: string;
  replyIntentAt?: string;
  // The reply the label above was given to. Missing on older conversations.
  replyIntentMessageId?: string;
  // Sticky outcome timestamps. Later replies may change replyIntent, but a
  // confirmed booking, strong interest and a refusal remain part of the
  // conversation's history.
  meetingBookedAt?: string;
  interestedAt?: string;
  refusedAt?: string;
  // Clears a manual follow-up task until a newer inbound reply is classified.
  manualFollowUpCompletedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type LinkedInInboxAttachment = {
  id: string;
  type: string;
  name?: string;
  // Only set for links LinkedIn serves publicly (shared posts). Files and
  // images load through the attachment route.
  url?: string;
  unavailable?: boolean;
};

export type LinkedInInboxMessage = {
  id: string;
  messageType?: string;
  chatId: string;
  direction: "inbound" | "outbound";
  senderName: string;
  body: string;
  createdAt: string;
  // InMail subject line.
  subject?: string;
  attachments?: LinkedInInboxAttachment[];
  reactions?: string[];
  // Thread notices such as "Message request accepted", shown as a line, not a bubble.
  event?: boolean;
  // Unsent on LinkedIn. The thread keeps a placeholder where it was.
  deleted?: boolean;
};

export type LinkedInInboxThread = {
  id: string;
  providerChatId: string;
  accountId: string;
  title: string;
  profileName?: string;
  profileHeadline?: string;
  profileUrl?: string;
  avatarUrl?: string;
  attendeeProviderId?: string;
  unread: boolean;
  updatedAt: string;
  messages: LinkedInInboxMessage[];
};

export type AutomationRun = {
  id: string;
  workspaceId?: string;
  kind: "cron" | "agent" | "campaign" | "webhook" | "people_engine" | "digest";
  status: "started" | "completed" | "error";
  message: string;
  createdAt: string;
};

/**
 * Durable per-day Activity Overview totals. Survives agent/group/lead deletes
 * so the dashboard chart keeps historical performance.
 */
export type ActivityDay = {
  id: string;
  workspaceId: string;
  day: string;
  found: number;
  contacted: number;
  replies: number;
  meetingsBooked: number;
  updatedAt: string;
};
