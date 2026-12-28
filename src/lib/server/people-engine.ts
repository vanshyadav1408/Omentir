import "server-only";

import { isDeepStrictEqual } from "node:util";
import { isLocalMode } from "@/lib/runtime-mode";
import {
  getAgent,
  listLeads,
  listLinkedInAccounts,
  loadWorkspaceLeadRejections,
  logAutomationRun,
  markLeadSignalPromoted,
  readDiscoveryBacklog,
  readSignalCache,
  saveDiscoveryBacklog,
  saveLeadRejections,
  updateAgentPeopleEngineCursor,
  upsertLead,
  upsertLeadSignal,
  writeSignalCache,
} from "./data";
import { cleanId, normalizeLinkedInProfileUrl, nowIso } from "./firebase";
import {
  finishTopic,
  groupsToLookFor,
  nextTopic,
  readsPerRun,
  startTopic,
  takePostRead,
  takeTopicRead,
  topicBroughtLead,
} from "./backfeed-finder";
import { releaseWorkspaceLead, wasWorkspaceLeadProcessed } from "./workspace-lead-history";
import { agentTargetLocations, matchesTargetLocation, searchableLocationNames } from "./geo";
import { getBlockedCountryKeys } from "./blacklist";
import { isLocationBlocked } from "../exclusions";
import { resolveLeadCountry } from "./lead-time-zone";
import { isAnonymousLinkedInProfile } from "./outreach-rules";
import {
  balanceTitleSeniority,
  expandedTargetTitles,
  matchesTargetTitle,
  planPeopleSearch,
} from "./ai";
import {
  LeadFilterCapReached,
  scoreLeadForProduct,
} from "./lead-qualification";
import {
  getLinkedInPostCreatedAt,
  getLinkedInPostCreatedAtRaw,
  getLinkedInPostId,
  getLinkedInPostText,
  getLinkedInPostUrl,
  linkedInPeopleSearchPausedUntil,
  linkedInSearchLimitReached,
  listLinkedInPostComments,
  listLinkedInPostReactions,
  listLinkedInPostsForProfile,
  normalizeLinkedInActor,
  profileSearchKeys,
  retrieveLinkedInProfileAndJobs,
  retrieveLinkedInCompanyEvidence,
  retrieveOwnLinkedInProfile,
  searchLinkedInEmployeesAtCompany,
  searchLinkedInPosts,
  searchLinkedInProfiles,
  searchLinkedInProfilesAtCompanies,
  takeLinkedInSearchLimitNotice,
  takeLinkedInSearchPauseNotice,
  type LinkedInSearchOutcome,
  type LinkedInSearchProgress,
} from "./linkedin";
import { isAccountRefused, isTemporaryFailure, LinkedInResponseError } from "./linkedin-errors";
import type {
  Agent,
  AgentSignalSources,
  Lead,
  LeadEngagementContext,
  LeadSignal,
  LeadSignalType,
  LinkedInAccount,
  ProductProfile,
} from "./types";
import {
  buildEngagementContext,
  buildPeopleEngineSourceQueue,
  buildStealPostSearchQueries,
  commentBuyingIntentScore,
  discoverySignalPriority,
  engagementLeadReason,
  formatEngagementSignalText,
  isLocationScopedPeopleSignal,
  isNoiseEngagementComment,
  isRecentEnough,
  isUnscopedKeywordPostEngagement,
  isWatchedPostSource,
  topicOfSource,
  topicSource,
  OWN_POST_SOURCE,
  selectStealPosts,
  shouldKeepStealComment,
  sortPostsByRelevance,
  STEAL_MAX_COMMENT_AGE_MS,
  STEAL_MAX_POST_AGE_MS,
} from "../competitor-engagement";
import { requestedCompanySize } from "../company-size";
import {
  buildStealProductTerms,
  productProfileIsReadyForSteal,
  targetingFromProductProfile,
} from "../steal-customers-targeting";
import {
  ALSO_POSTS,
  recentLinkedInActivityFromPosts,
  recentLinkedInActivityFromSignals,
  LINKEDIN_ACTIVITY_WINDOW_DAYS,
} from "../linkedin-activity";
import type { LinkedInActivityEvidence } from "../linkedin-activity";
import {
  planPeopleEngineSourceRun,
  selectDailyTargetLocation,
} from "../people-engine-rotation";
import { titleMatchPriority } from "../people-engine-ranking";
import {
  agentSignalTriggers,
  buildSignalSearches,
  INTENT_SIGNAL_LABELS,
  companyEventsForDay,
  companyNameKey,
  couldBeSameCompany,
  isWebSignalTrigger,
  PEOPLE_PER_COMPANY,
  SIGNAL_WINDOW_DAYS,
  type IntentSignalEvent,
  type SignalPerson,
  type SignalSearch,
} from "../intent-signals";
import { findSignalCompanyPeople, findSignalEvents } from "./intent-signals";
import { conflictingExecutives, intentProduct, type IntentEvidence } from "./intent-scoring";

// 65 matches scoreLeadForProduct's "clear functional buyer" band so people
// whose job needs the product are not discarded for imperfect title wording.
const QUALIFIED_SCORE_THRESHOLD = 65;
const DEFAULT_DAILY_QUALIFIED_LEAD_CAP = 75;
// Each enrichment is a live LinkedIn profile view through the user's account.
// Capped per run so one agent cannot burn unlimited views; kept well above
// dailyLeadLimit because most enrichments fail region/score gates before a
// lead is saved.
const DEFAULT_MAX_ENRICHMENTS_PER_RUN = 500;
const PEOPLE_ENGINE_RUN_MS = 15 * 60 * 1000;
const STOP_BUFFER_MS = 15 * 1000;
// Leave this much of the run for enrichment + scoring. Collecting 200
// candidates and then timing out during the first dozen model calls is how
// agents logged "20 new leads" against a 75 target.
const QUALIFY_RESERVE_MS = 8 * 60 * 1000;
// What one person takes to look up and judge, for keeping less than the full
// reserve when a run found only a few.
const QUALIFY_ONE_MS = 12 * 1000;
// How often a person is tried again after a failed lookup, score or save.
const MAX_FAILURES = 3;
// Scores in a row without an answer after which the run ends: the service is
// down, and everyone left waits for the next run.
const MAX_UNANSWERED_IN_A_ROW = 3;
// How often someone may stay without a score. An outage can last for days.
const MAX_UNANSWERED = 8;
// Verdicts are saved in groups this large, so a deploy that ends a run early
// loses a few of them and not all.
const VERDICTS_PER_SAVE = 20;
// How long someone counts toward PEOPLE_PER_COMPANY.
const COMPANY_EVENT_MS = 30 * 24 * 60 * 60 * 1000;
// Competitor/founder pages: pull enough recent posts that product launches and
// demo threads are still in the window, then rank by product keywords.
const SOURCE_POST_LIMIT = 8;
const STEAL_SOURCE_POST_LIMIT = 10;
const STEAL_POST_FETCH_LIMIT = 20;
// Per competitor company: employees whose posts we scan (not added as leads).
const STEAL_EMPLOYEES_PER_COMPANY = 10;
// Recent posts per employee whose comments we scan for buyers.
const STEAL_EMPLOYEE_POST_LIMIT = 4;
// Finding a competitor's staff takes up to eight searches and they rarely
// change, so one list serves every run for a few days.
const STAFF_TTL_MS = 3 * 24 * 60 * 60 * 1000;
const POST_ENGAGER_LIMIT = 40;
const STEAL_KEYWORD_POST_LIMIT = 4;
// Fetched per topic, so the pick above can choose the posts about the product.
const STEAL_KEYWORD_POST_FETCH_LIMIT = 10;
// What one page of LinkedIn's post search holds.
const TOPIC_POST_LIMIT = 3;
const KEYWORD_PROFILE_LIMIT = 40;
const TITLE_PROFILE_LIMIT = 40;
const COMPANY_FILTERED_PROFILE_LIMIT = 40;

type SearchCriteria = {
  titles: string[];
  industries: string[];
  locations: string[];
  keywords: string[];
  postKeywords: string[];
  reasonsToMatch: string[];
  useCases: string[];
  roleVocabulary: string[];
};

type ObservedSignal = {
  evidence?: string[];
  roleConflict?: boolean;
  personKey: string;
  lead: Partial<Lead>;
  signalType: LeadSignalType;
  signalSource: string;
  signalText: string;
  signalUrl: string;
  signalObservedAt: string;
  // Only a timestamp produced by the person's own post, comment, or reaction.
  // Search observation time must never populate this field.
  activityObservedAt?: string;
  leadReason: string;
  engagementContext?: LeadEngagementContext;
};

type Candidate = {
  personKey: string;
  lead: Partial<Lead>;
  signals: ObservedSignal[];
  // Runs that could not finish with this person for reasons that say nothing
  // about them: a failed lookup or save, and scoring that gave no answer.
  failures?: number;
  unanswered?: number;
};

type ParsedLinkedInSource = {
  identifier: string;
  isCompany: boolean;
  label: string;
};

type PeopleEngineSource =
  | { kind: "competitor"; value: string; key: string }
  | { kind: "founder"; value: string; key: string }
  | { kind: "keyword"; value: string; key: string }
  | { kind: "title"; value: string; key: string };

export function isStealCustomersAgent(
  agent: Pick<Agent, "mode" | "signalSources" | "filters">,
) {
  if (agent.mode === "steal_customers") return true;
  // Defense in depth: competitor/founder URLs with no title ICP is always steal.
  const hasStealSources = Boolean(
    agent.signalSources?.competitorUrls?.some((value) => value.trim()) ||
      agent.signalSources?.founderUrls?.some((value) => value.trim()),
  );
  const hasTitles = Boolean(agent.filters?.titles?.some((value) => value.trim()));
  return hasStealSources && !hasTitles;
}

export function agentUsesPeopleEngine(agent: Agent) {
  // Current agents already use signals mode. Older prompt/filter agents must
  // use the same qualified path instead of the legacy search loop.
  return agent.mode !== "outreach";
}

function unique(values: string[]) {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function hasRunTime(deadline: number) {
  return Date.now() < deadline - STOP_BUFFER_MS;
}

function getSourceKeywords(
  agent: Agent,
  criteria: SearchCriteria,
) {
  // Agent-configured titles/keywords first. Signal phrases like "hiring SDR"
  // are intent noise for people search unless paired with a real role title.
  const agentTitles = unique([
    ...agent.filters.titles,
    ...criteria.titles,
  ]).slice(0, 8);
  const filterKeywords = unique([...agent.filters.keywords, ...criteria.keywords]).slice(0, 12);
  const roleContextQueries = filterKeywords.slice(0, 4).flatMap((keyword) =>
    agentTitles.slice(0, 4).map((title) => `${keyword} ${title}`),
  );
  const signalWithRole = (agent.signalSources?.keywords || []).slice(0, 6).flatMap((keyword) =>
    agentTitles.slice(0, 2).map((title) => `${title} ${keyword}`),
  );
  const titleIndustry = agentTitles.slice(0, 4).flatMap((title) =>
    (agent.filters.industries.length
      ? agent.filters.industries
      : criteria.industries
    )
      .slice(0, 2)
      .map((industry) => `${title} ${industry}`),
  );

  return unique([
    ...filterKeywords,
    ...roleContextQueries,
    ...titleIndustry,
    ...signalWithRole,
    ...criteria.roleVocabulary.slice(0, 6),
    // Standalone signal phrases last (lowest priority for people search).
    ...(agent.signalSources?.keywords || []).slice(0, 4),
  ]).slice(0, 40);
}

function getSearchTitles(agent: Agent, profile: ProductProfile | null, criteria: SearchCriteria) {
  // Steal customers: commenters are the pool; do not hard-filter by buyer titles.
  // Fit is decided later against My Product via scoreLeadForProduct.
  if (agent.mode === "steal_customers") return [];

  // Agent-created titles are the contract with the user. Search those first so
  // discovery matches the agent setup, not a diluted AI expansion of the product.
  return balanceTitleSeniority(
    unique([
      ...agent.filters.titles,
      ...criteria.titles,
      ...expandedTargetTitles(agent, profile),
    ]),
  ).slice(0, 15);
}

/**
 * One title or keyword, searched in one of the target countries, with wider
 * searches behind it for when LinkedIn shows nobody there.
 */
async function searchPeopleForAgentQuery(input: {
  agent: Agent;
  account: LinkedInAccount;
  title?: string;
  keyword?: string;
  targetLocations: string[];
  limit: number;
  excludeKeys?: Set<string>;
  skipProfile?: (lead: Partial<Lead>) => boolean;
  locationSlot?: number;
  progress: LinkedInSearchProgress;
  outcome: LinkedInSearchOutcome;
}): Promise<Partial<Lead>[]> {
  // Searching every target country for every title/keyword turns one agent
  // run into dozens of Classic searches, which regularly exhausts LinkedIn's
  // provider allowance before any profile can be qualified. Spread each
  // independent query across the requested countries instead. The query is
  // stable, so the same role stays in its assigned market while the rotated
  // source queue covers the rest over subsequent runs.
  // Expand regions first: "European Union" is not a LinkedIn location id, and
  // stuffing all 27 members into one search returns empty on Classic.
  const country = selectDailyTargetLocation(
    input.title || input.keyword || "people",
    searchableLocationNames(input.targetLocations),
    Date.now(),
    input.locationSlot,
  );
  const outcome: LinkedInSearchOutcome = { shown: 0, ended: false };
  const search = (criteria: { titles?: string[]; keywords?: string[]; locations?: string[] }) =>
    searchLinkedInProfiles({
      accountId: input.account.accountId,
      criteria: { titles: [], industries: [], locations: [], keywords: [], ...criteria },
      limit: input.limit,
      agent: input.agent,
      excludeKeys: input.excludeKeys,
      skipProfile: input.skipProfile,
      progress: input.progress,
      outcome,
    });
  const asked = {
    titles: input.title ? [input.title] : [],
    keywords: input.keyword ? [input.keyword] : [],
  };

  let people = await search({ ...asked, locations: country ? [country] : [] });
  const showsNobodyThere = !outcome.shown && !outcome.ended;
  // The country as a word in the query finds other people. Worth asking once
  // LinkedIn has nobody more to show for the country itself, or holds this
  // account back to three people, but not when it only showed known people.
  if (!people.length && country && (outcome.shown <= 3 || outcome.ended)) {
    people = await search({ keywords: [[input.title, input.keyword, country].filter(Boolean).join(" ")] });
  }
  // Last resort: unscoped title/keyword search. Location gate after enrich
  // still drops wrong-country profiles; without this, India-network accounts
  // often get zero Classic results for US/UK/AU location ids.
  if (!people.length && country && showsNobodyThere) {
    people = await search(asked);
  }

  input.outcome.shown += outcome.shown;
  input.outcome.ended ||= outcome.ended;
  return people;
}

function parseLinkedInSource(value: string): ParsedLinkedInSource | null {
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    const parts = url.pathname.split("/").filter(Boolean);
    const companyIndex = parts.findIndex((part) => /^(?:company|school|showcase)$/i.test(part));
    const profileIndex = parts.findIndex((part) => /^(?:in|pub)$/i.test(part));
    const index = companyIndex >= 0 ? companyIndex : profileIndex;
    const identifier = index >= 0 ? parts[index + 1] : parts.at(-1);

    if (!identifier) return null;

    const isCompany = companyIndex >= 0;
    const name = decodeURIComponent(identifier);
    return {
      identifier,
      isCompany,
      // Human-readable slug for lead reasons and keyword post search. A
      // personal link often ends in an id ("jane-doe-1a2b3c4d") nobody writes.
      label: (isCompany ? name : name.replace(/-(?=[0-9a-f]*\d)[0-9a-f]{6,10}$/i, "")).replace(/[-_]+/g, " "),
    };
  } catch {
    return null;
  }
}

function getPublicIdentifier(linkedInUrl?: string) {
  if (!linkedInUrl) return "";

  try {
    const url = new URL(/^https?:\/\//i.test(linkedInUrl) ? linkedInUrl : `https://${linkedInUrl}`);
    const parts = url.pathname.split("/").filter(Boolean);
    const profileIndex = parts.findIndex((part) => part === "in" || part === "pub");
    return profileIndex >= 0 ? parts[profileIndex + 1] || "" : "";
  } catch {
    return "";
  }
}

function leadIdentityValue(lead: Partial<Lead>) {
  return (
    normalizeLinkedInProfileUrl(lead.linkedInUrl) ||
    lead.providerProfileId ||
    [lead.name, lead.title, lead.company].filter(Boolean).join("|")
  );
}

function personKeyFromLead(lead: Partial<Lead>) {
  return cleanId(leadIdentityValue(lead));
}

function expectedLeadId(workspaceId: string, lead: Partial<Lead>) {
  return `${workspaceId}-${cleanId(leadIdentityValue(lead) || lead.name || "lead")}`;
}

function findKnownLead(
  existingLeadsById: Map<string, Lead>,
  existingByProviderId: Map<string, Lead>,
  existingByUrl: Map<string, Lead>,
  workspaceId: string,
  lead: Partial<Lead>,
) {
  const byDocId = existingLeadsById.get(expectedLeadId(workspaceId, lead));
  if (byDocId) return byDocId;
  if (lead.providerProfileId) {
    const byProvider = existingByProviderId.get(lead.providerProfileId.toLowerCase());
    if (byProvider) return byProvider;
  }
  const url = normalizeLinkedInProfileUrl(lead.linkedInUrl);
  if (url) {
    const byUrl = existingByUrl.get(url);
    if (byUrl) return byUrl;
  }
  const slug = getPublicIdentifier(lead.linkedInUrl).toLowerCase();
  if (slug) {
    return existingByProviderId.get(slug) || existingByUrl.get(`slug:${slug}`);
  }
  return undefined;
}

function rememberLead(
  existingLeadIds: Set<string>,
  existingLeadsById: Map<string, Lead>,
  existingByProviderId: Map<string, Lead>,
  existingByUrl: Map<string, Lead>,
  lead: Lead,
) {
  existingLeadIds.add(lead.id);
  existingLeadsById.set(lead.id, lead);
  if (lead.providerProfileId) {
    existingByProviderId.set(lead.providerProfileId.toLowerCase(), lead);
  }
  const url = normalizeLinkedInProfileUrl(lead.linkedInUrl);
  if (url) existingByUrl.set(url, lead);
  const slug = getPublicIdentifier(lead.linkedInUrl).toLowerCase();
  if (slug) existingByUrl.set(`slug:${slug}`, lead);
}

function mergeLead(base: Partial<Lead>, next: Partial<Lead>) {
  return {
    ...base,
    ...Object.fromEntries(
      Object.entries(next).filter(([, value]) => value !== undefined && value !== ""),
    ),
  };
}

function addObservedSignal(
  candidates: Map<string, Candidate>,
  input: Omit<ObservedSignal, "personKey">,
) {
  if (isAnonymousLinkedInProfile(input.lead)) return;
  const personKey = personKeyFromLead(input.lead);
  if (!personKey) return;

  const signal = { ...input, personKey };
  const existing = candidates.get(personKey);

  if (existing) {
    existing.lead = mergeLead(existing.lead, input.lead);
    // Someone waiting since an earlier run is found by the same post or search
    // again. That is one signal, not two.
    const known = existing.signals.findIndex((item) =>
      item.signalType === signal.signalType &&
      item.signalSource === signal.signalSource &&
      item.signalUrl === signal.signalUrl &&
      // Without links of their own, two comments under one post share its link.
      (item.signalType !== "post_comment" || item.signalText === signal.signalText));
    if (known < 0) existing.signals.push(signal);
    else existing.signals[known] = signal;
    return;
  }

  candidates.set(personKey, {
    personKey,
    lead: input.lead,
    signals: [signal],
  });
}

async function logSourceError(agent: Agent, label: string, error: unknown) {
  await logAutomationRun({
    workspaceId: agent.workspaceId,
    kind: "people_engine",
    status: "error",
    message: `${label}: ${error instanceof Error ? error.message : "Signal collection failed"}`,
  });
}

async function collectPostEngagers(input: {
  agent: Agent;
  account: LinkedInAccount;
  candidates: Map<string, Candidate>;
  postId: string;
  postText: string;
  postUrl: string;
  sourceLabel: string;
  observedAt: string;
  /** Steal-customers: comments only, fresh, intent-bearing. */
  stealMode?: boolean;
  /** Product/problem terms from this workspace (any industry). */
  productKeywords?: string[];
  /** Identity keys of people whose own replies are not a buyer's interest. */
  skipPeople: Set<string>;
}) {
  const stealMode = Boolean(input.stealMode);
  const productKeywords = input.productKeywords || [];
  // A reaction cannot supply the passage Intent Signals needs.
  const allowReactions =
    !stealMode && !agentSignalTriggers(input.agent).length && isWatchedPostSource(input.sourceLabel);
  const isSkipped = (lead: Partial<Lead>) =>
    profileSearchKeys(lead).some((key) => input.skipPeople.has(key));
  const comments = await listLinkedInPostComments({
    accountId: input.account.accountId,
    postId: input.postId,
    limit: POST_ENGAGER_LIMIT,
  });

  for (const comment of comments) {
    const commentText = (comment.text || "").trim();
    if (stealMode) {
      if (
        !shouldKeepStealComment({
          commentText,
          commentCreatedAt: comment.createdAt || "",
          postCreatedAt: input.observedAt,
          productKeywords,
        })
      ) {
        continue;
      }
    } else if (isNoiseEngagementComment(commentText)) {
      // Keep substantive comments only. "Congrats!" and emoji do not convert.
      continue;
    }

    const lead = normalizeLinkedInActor(comment.profile);
    if (!lead || isSkipped(lead)) continue;

    const engagementContext = buildEngagementContext({
      kind: "comment",
      postText: input.postText,
      postUrl: input.postUrl,
      sourceLabel: input.sourceLabel,
      commentText,
      commentUrl: comment.url || "",
    });

    addObservedSignal(input.candidates, {
      lead,
      signalType: "post_comment",
      signalSource: input.sourceLabel,
      signalText: formatEngagementSignalText({
        kind: "comment",
        postText: input.postText,
        commentText,
      }),
      signalUrl: comment.url || input.postUrl,
      signalObservedAt: comment.createdAt || input.observedAt || nowIso(),
      activityObservedAt: comment.createdAt || input.observedAt || undefined,
      leadReason: engagementLeadReason(input.sourceLabel, "comment"),
      engagementContext,
    });
  }

  // After the comments, so a failed read of the likes costs only the likes.
  const reactions = allowReactions
    ? await listLinkedInPostReactions({
        accountId: input.account.accountId,
        postId: input.postId,
        limit: POST_ENGAGER_LIMIT,
      })
    : [];
  for (const reaction of reactions) {
    const lead = normalizeLinkedInActor(reaction.profile);
    if (!lead || isSkipped(lead)) continue;

    const engagementContext = buildEngagementContext({
      kind: "reaction",
      postText: input.postText,
      postUrl: input.postUrl,
      sourceLabel: input.sourceLabel,
    });

    addObservedSignal(input.candidates, {
      lead,
      signalType: "post_reaction",
      signalSource: input.sourceLabel,
      signalText: formatEngagementSignalText({
        kind: "reaction",
        postText: input.postText,
        reactionType: reaction.type,
      }),
      signalUrl: reaction.url || input.postUrl,
      signalObservedAt: reaction.createdAt || input.observedAt || nowIso(),
      activityObservedAt: reaction.createdAt || input.observedAt || undefined,
      leadReason: engagementLeadReason(input.sourceLabel, "reaction"),
      engagementContext,
    });
  }
}

type LinkedInPosts = Awaited<ReturnType<typeof listLinkedInPostsForProfile>>;

// What reading posts shares across all sources of one run.
type PostReading = {
  agent: Agent;
  account: LinkedInAccount;
  candidates: Map<string, Candidate>;
  stealMode: boolean;
  productKeywords: string[];
  // Posts already read, so one that a topic search finds again costs nothing.
  seenPosts: Set<string>;
  // The user and competitors' staff.
  skipPeople: Set<string>;
  // False once the run should go on to judging the people it has.
  keepCollecting: () => boolean;
  // Something could not be read now and may be readable later today.
  missedSome: boolean;
  // Watched links LinkedIn has no page for, so the user can replace them.
  deadLinks: Set<string>;
  // LinkedIn holds people search back on every account for now.
  searchPaused: () => boolean;
};

/** Throws only when LinkedIn refuses the account, which the next post would meet too. */
async function collectEngagersFromPosts(
  reading: PostReading,
  input: {
    posts: LinkedInPosts;
    sourceLabel: string;
    fallbackUrl: string;
    postLimit: number;
    // A topic search finds posts by buyers too. On a watched page the writer is
    // the competitor.
    writersMayBuy?: boolean;
    // Asked before each post. False when no read is left for it.
    payForPost?: () => Promise<boolean>;
  },
) {
  const unread = input.posts.filter((post) => {
    const postId = getLinkedInPostId(post);
    return postId && !reading.seenPosts.has(postId);
  });
  let posts = reading.stealMode
    ? selectStealPosts(unread, {
        getText: (post) => getLinkedInPostText(post),
        getCreatedAt: (post) => getLinkedInPostCreatedAtRaw(post) || undefined,
        keywords: reading.productKeywords,
        limit: input.postLimit,
      })
    : sortPostsByRelevance(unread, (post) => getLinkedInPostText(post), reading.productKeywords);
  if (agentSignalTriggers(reading.agent).length) {
    // Intent Signals counts two weeks back, so old posts must not take the
    // places of new ones.
    const isNew = (post: LinkedInPosts[number]) =>
      isRecentEnough(getLinkedInPostCreatedAtRaw(post), STEAL_MAX_POST_AGE_MS);
    posts = [...posts.filter(isNew), ...posts.filter((post) => !isNew(post))];
  }
  posts = posts.slice(0, input.postLimit);

  const failures: unknown[] = [];
  for (const post of posts) {
    if (!reading.keepCollecting()) break;
    if (input.payForPost && !(await input.payForPost())) break;
    const postId = getLinkedInPostId(post);
    reading.seenPosts.add(postId);
    const author = input.writersMayBuy ? null : normalizeLinkedInActor(post.author || post.user);
    try {
      await collectPostEngagers({
        agent: reading.agent,
        account: reading.account,
        candidates: reading.candidates,
        postId,
        postText: getLinkedInPostText(post),
        postUrl: getLinkedInPostUrl(post) || input.fallbackUrl,
        sourceLabel: input.sourceLabel,
        observedAt: getLinkedInPostCreatedAtRaw(post),
        stealMode: reading.stealMode,
        productKeywords: reading.productKeywords,
        skipPeople: new Set([...reading.skipPeople, ...(author ? profileSearchKeys(author) : [])]),
      });
    } catch (error) {
      if (isAccountRefused(error)) throw error;
      failures.push(error);
    }
  }
  reading.missedSome ||= failures.some(isTemporaryFailure);
  if (failures.length) {
    const [first] = failures;
    await logSourceError(
      reading.agent,
      input.sourceLabel,
      new Error(`${failures.length} of ${posts.length} posts could not be read: ${first instanceof Error ? first.message : "unknown error"}`),
    );
  }
}

/** People who work at a competitor: their posts are read, they are never leads. */
async function findCompetitorStaff(
  reading: PostReading,
  company: { identifier: string; label: string },
): Promise<Partial<Lead>[]> {
  const key = `staff:v1:${reading.agent.workspaceId}|${company.identifier.toLowerCase()}`;
  const stored = await readSignalCache<Partial<Lead>[]>(key, STAFF_TTL_MS).catch(() => null);
  if (stored) return stored;

  const staff = (
    await searchLinkedInEmployeesAtCompany({
      accountId: reading.account.accountId,
      companyLabel: company.label,
      companyIdentifier: company.identifier,
      limit: STEAL_EMPLOYEES_PER_COMPANY,
      agent: reading.agent,
    })
  ).map(({ name, linkedInUrl, providerProfileId }) => ({ name, linkedInUrl, providerProfileId }));
  // A pause in the middle leaves half a list. Nobody found is often a search
  // LinkedIn held back. Both are asked again.
  if (reading.searchPaused()) reading.missedSome = true;
  else if (staff.length) await writeSignalCache(key, staff, STAFF_TTL_MS).catch(() => {});
  return staff;
}

/** Returns false when LinkedIn refused the account, so the run stops asking. */
async function collectFromLinkedInSource(
  reading: PostReading,
  input: { sourceUrl: string; sourceKind: "competitor" | "founder" },
): Promise<boolean> {
  const parsed = parseLinkedInSource(input.sourceUrl);
  if (!parsed) {
    await logSourceError(reading.agent, input.sourceUrl, new Error("Invalid LinkedIn source URL."));
    return true;
  }

  const { stealMode } = reading;
  const labelOf = (name: string) =>
    input.sourceKind === "competitor" ? `competitor ${name}` : `employee/founder ${name}`;
  let label = parsed.label;
  try {
    // 1) Posts on the company page or the named person profile itself. A page
    // that cannot be read does not keep us from its staff's posts.
    let posts: LinkedInPosts = [];
    try {
      posts = await listLinkedInPostsForProfile({
        accountId: reading.account.accountId,
        identifier: parsed.identifier,
        isCompany: parsed.isCompany,
        limit: stealMode ? STEAL_POST_FETCH_LIMIT : Math.max(SOURCE_POST_LIMIT, 12),
      });
      reading.deadLinks.delete(input.sourceUrl);
    } catch (error) {
      if (isAccountRefused(error)) throw error;
      if (error instanceof LinkedInResponseError && error.status === 404) reading.deadLinks.add(input.sourceUrl);
      reading.missedSome ||= isTemporaryFailure(error);
      await logSourceError(reading.agent, labelOf(label), error);
    }
    // A link by number does not name the company. Its posts do.
    if (parsed.isCompany && !/\p{L}/u.test(label)) {
      label = posts.map((post) => (post.author || post.user)?.name?.trim()).find(Boolean) || label;
    }

    // 2) Steal + company URL: also find employees at that company, pull their
    // personal posts, and treat commenters on those posts as buyer candidates.
    // Employees themselves are content sources only, not added as leads.
    let staff: Partial<Lead>[] = [];
    if (stealMode && parsed.isCompany) {
      try {
        staff = await findCompetitorStaff(reading, { identifier: parsed.identifier, label });
      } catch (error) {
        // LinkedIn can refuse people search alone, so the page is still read.
        reading.missedSome ||= isTemporaryFailure(error);
        await logSourceError(reading.agent, `staff of ${labelOf(label)}`, error);
      }
      for (const person of staff) {
        for (const key of profileSearchKeys(person)) reading.skipPeople.add(key);
      }
      await logAutomationRun({
        workspaceId: reading.agent.workspaceId,
        kind: "people_engine",
        status: "completed",
        message:
          `Steal Customers source ${labelOf(label)}: ${staff.length} employees found` +
          ` for post scanning (commenters become lead candidates).`,
      }).catch(() => {});
    }

    await collectEngagersFromPosts(reading, {
      posts,
      sourceLabel: labelOf(label),
      fallbackUrl: input.sourceUrl,
      postLimit: stealMode ? STEAL_SOURCE_POST_LIMIT : SOURCE_POST_LIMIT,
    });

    for (const person of staff) {
      if (!reading.keepCollecting()) break;
      if (isAnonymousLinkedInProfile(person)) continue;
      // By member id first: posts under a public name cost a profile view to
      // find out whose name it is.
      const identifier = person.providerProfileId || getPublicIdentifier(person.linkedInUrl);
      if (!identifier) continue;
      const personLabel = `employee ${person.name || identifier} @ ${label}`;
      try {
        await collectEngagersFromPosts(reading, {
          posts: await listLinkedInPostsForProfile({
            accountId: reading.account.accountId,
            identifier,
            isCompany: false,
            limit: STEAL_EMPLOYEE_POST_LIMIT + 2,
          }),
          sourceLabel: personLabel,
          fallbackUrl: person.linkedInUrl || input.sourceUrl,
          postLimit: STEAL_EMPLOYEE_POST_LIMIT,
        });
      } catch (error) {
        if (isAccountRefused(error)) throw error;
        reading.missedSome ||= isTemporaryFailure(error);
        await logSourceError(reading.agent, personLabel, error);
      }
    }
    return true;
  } catch (error) {
    await logSourceError(reading.agent, labelOf(label), error);
    return !isAccountRefused(error);
  }
}

async function collectFromConnectedAccountPosts(
  reading: PostReading,
  input: {
    ownProfile: Awaited<ReturnType<typeof retrieveOwnLinkedInProfile>>;
    targetLocations: string[];
  },
) {
  const { ownProfile } = input;
  const ownIdentifier = ownProfile?.providerProfileId || ownProfile?.publicIdentifier;
  // Someone abroad rarely has followers in the target countries. A blank
  // location passes: LinkedIn often leaves out where the account itself is.
  if (!ownProfile || !ownIdentifier || !matchesTargetLocation(ownProfile.location, input.targetLocations)) return;
  try {
    const posts = await listLinkedInPostsForProfile({
      accountId: reading.account.accountId,
      identifier: ownIdentifier,
      limit: 5,
    });
    const recentPosts = posts.filter((post) =>
      recentLinkedInActivityFromPosts([
        { createdAt: getLinkedInPostCreatedAtRaw(post) },
      ]),
    );
    await collectEngagersFromPosts(reading, {
      posts: recentPosts,
      sourceLabel: OWN_POST_SOURCE,
      fallbackUrl: "",
      postLimit: 3,
    });
  } catch (error) {
    await logSourceError(reading.agent, OWN_POST_SOURCE, error);
  }
}

/**
 * People who comment on posts about the product, picked the way Steal Customers
 * picks them. Returns false when LinkedIn refused the account, so the run stops
 * asking.
 */
async function collectFromTopic(
  reading: PostReading,
  topic: string,
  payForPost: () => Promise<boolean>,
): Promise<boolean> {
  const sourceLabel = topicSource(topic);
  try {
    await startTopic(reading.agent, topic);
    const posts = await searchLinkedInPosts({
      accountId: reading.account.accountId, keywords: topic, limit: TOPIC_POST_LIMIT,
    });
    // No posts at all can also be LinkedIn holding the search back.
    if (posts.length) await finishTopic(reading.agent, topic);
    await collectEngagersFromPosts(reading, {
      posts, sourceLabel, fallbackUrl: "", postLimit: TOPIC_POST_LIMIT, payForPost,
    });
    return true;
  } catch (error) {
    await logSourceError(reading.agent, sourceLabel, error);
    return !isAccountRefused(error);
  }
}

// What the title and keyword searches of one run share.
type PeopleSearching = {
  agent: Agent;
  account: LinkedInAccount;
  candidates: Map<string, Candidate>;
  targetLocations: string[];
  excludeKeys?: Set<string>;
  skipProfile?: (lead: Partial<Lead>) => boolean;
  locationSlot?: number;
  // Where each search stopped in earlier runs, moved on by this one.
  progress: LinkedInSearchProgress;
  // What LinkedIn showed over all searches, people the workspace knows included.
  outcome: LinkedInSearchOutcome;
  // A search got no answer, so an empty result says nothing about the titles.
  failed?: boolean;
};

/** Returns false when LinkedIn refused the account, so the run stops asking. */
async function collectFromKeyword(searching: PeopleSearching, keyword: string): Promise<boolean> {
  const sourceLabel = `LinkedIn keyword "${keyword}"`;
  try {
    // People search only. Keyword post mining (authors + reactors) is global,
    // unscoped, and historically drowned location-targeted discovery.
    const profiles = await searchPeopleForAgentQuery({
      ...searching,
      keyword,
      limit: KEYWORD_PROFILE_LIMIT,
    });

    for (const lead of profiles) {
      addObservedSignal(searching.candidates, {
        lead,
        signalType: "keyword_search",
        signalSource: sourceLabel,
        signalText: keyword,
        signalUrl: lead.linkedInUrl || "",
        signalObservedAt: nowIso(),
        leadReason: `Matched ${sourceLabel}`,
      });
    }
    return true;
  } catch (error) {
    searching.failed = true;
    await logSourceError(searching.agent, sourceLabel, error);
    return !isAccountRefused(error);
  }
}

/** Returns false when LinkedIn refused the account, so the run stops asking. */
async function collectFromTitle(searching: PeopleSearching, title: string): Promise<boolean> {
  const sourceLabel = `LinkedIn title "${title}"`;
  try {
    // Primary path: agent job titles. Discovery is driven by the agent's
    // configured roles, not post engagers or product-only expansion.
    const profiles = await searchPeopleForAgentQuery({
      ...searching,
      title,
      limit: TITLE_PROFILE_LIMIT,
    });

    for (const lead of profiles) {
      addObservedSignal(searching.candidates, {
        lead,
        signalType: "profile_search",
        signalSource: sourceLabel,
        signalText: title,
        signalUrl: lead.linkedInUrl || "",
        signalObservedAt: nowIso(),
        // LinkedIn also shows people whose title only comes near the one asked
        // for. The reason is on the lead and goes to scoring, so it says which.
        leadReason: lead.title && matchesTargetTitle(lead.title, [title])
          ? `Job title match: ${title}`
          : `Found by searching "${title}"`,
      });
    }
    return true;
  } catch (error) {
    searching.failed = true;
    await logSourceError(searching.agent, sourceLabel, error);
    return !isAccountRefused(error);
  }
}

/**
 * When Classic people search returns zero (common on restricted free accounts),
 * post search still works and returns authors with real provider ids. Keep only
 * authors whose headline matches the agent titles so this stays role discovery,
 * not unscoped post-noise mining.
 */
async function collectFromRolePostAuthors(input: {
  agent: Agent;
  account: LinkedInAccount;
  candidates: Map<string, Candidate>;
  titles: string[];
  roleVocabulary: string[];
  excludeKeys?: Set<string>;
  limit?: number;
}): Promise<number> {
  const limit = input.limit ?? 20;
  let added = 0;
  const seen = new Set<string>();

  for (const title of input.titles.slice(0, 6)) {
    if (added >= limit) break;
    const queries = [title, `my day as a ${title}`, `as a ${title}`];
    for (const query of queries) {
      if (added >= limit) break;
      try {
        const posts = await searchLinkedInPosts({
          accountId: input.account.accountId,
          keywords: query,
          limit: 12,
        });
        for (const post of posts) {
          if (added >= limit) break;
          const author = post.author || post.user;
          if (!author || (author as { is_company?: boolean }).is_company) continue;
          const lead = normalizeLinkedInActor(author);
          if (!lead) continue;
          if (!matchesTargetTitle(lead.title || "", input.titles, input.roleVocabulary)) {
            continue;
          }
          const key = (lead.providerProfileId || lead.linkedInUrl || lead.name || "")
            .toLowerCase();
          if (!key || seen.has(key)) continue;
          if (
            input.excludeKeys?.size &&
            profileSearchKeys(lead).some((item) => input.excludeKeys!.has(item))
          ) {
            continue;
          }
          seen.add(key);
          addObservedSignal(input.candidates, {
            lead,
            signalType: "profile_search",
            signalSource: `LinkedIn title post author "${title}"`,
            signalText: getLinkedInPostText(post).slice(0, 280) || title,
            signalUrl: getLinkedInPostUrl(post) || lead.linkedInUrl || "",
            signalObservedAt:
              getLinkedInPostCreatedAtRaw(post) || getLinkedInPostCreatedAt(post) || nowIso(),
            activityObservedAt: getLinkedInPostCreatedAtRaw(post) || undefined,
            leadReason: `Job title match from public post author: ${title}`,
          });
          added += 1;
        }
      } catch (error) {
        await logSourceError(input.agent, `title post author "${title}"`, error);
      }
    }
  }

  return added;
}

/** Returns false when LinkedIn refused the account, so the run stops asking. */
async function collectFromCompanyFilteredSearch(
  searching: PeopleSearching,
  input: { titles: string[]; industries: string[]; companySize: { min: number; max: number } },
): Promise<boolean> {
  const sourceLabel =
    `LinkedIn companies with ${input.companySize.min}-${input.companySize.max} employees`;
  try {
    const profiles = await searchLinkedInProfilesAtCompanies({
      accountId: searching.account.accountId,
      titles: input.titles,
      industries: input.industries,
      locations: searching.targetLocations,
      companySize: input.companySize,
      limit: COMPANY_FILTERED_PROFILE_LIMIT,
      agent: searching.agent,
      excludeKeys: searching.excludeKeys,
      skipProfile: searching.skipProfile,
      progress: searching.progress,
    });
    searching.outcome.shown += profiles.length;

    for (const lead of profiles) {
      addObservedSignal(searching.candidates, {
        lead,
        signalType: "profile_search",
        signalSource: sourceLabel,
        signalText: sourceLabel,
        signalUrl: lead.linkedInUrl || "",
        signalObservedAt: nowIso(),
        leadReason: `Current employer matched LinkedIn's ${input.companySize.min}-${input.companySize.max} employee company filter`,
      });
    }
    return true;
  } catch (error) {
    searching.failed = true;
    await logSourceError(searching.agent, sourceLabel, error);
    return !isAccountRefused(error);
  }
}

const SIGNAL_SOURCE: Record<IntentSignalEvent["trigger"], string> = {
  funding: "funding news",
  hiring: "job post",
  new_job: "LinkedIn post",
  topic_post: "LinkedIn post",
};

/**
 * Intent signals from the web: people who posted (new job, a topic) and the
 * buyers at companies in the news (funding, hiring). They are only candidates
 * here. Each still has to pass the title, location, enrichment and fit gates
 * like anyone else, so a signal alone never makes a lead.
 */
async function collectFromIntentSignals(input: {
  agent: Agent;
  candidates: Map<string, Candidate>;
  searches: SignalSearch[];
  industries: string[];
  targetLocations: string[];
  blockedCountries: Awaited<ReturnType<typeof getBlockedCountryKeys>>;
  titles: string[];
  matchTitles: string[];
  roleVocabulary: string[];
  daySlot: number;
  deadline: number;
  // A search or lookup that failed may work later today.
  onFailure: () => void;
}) {
  let added = 0;
  const fits = (title = "") => Boolean(title) && matchesTargetTitle(title, input.matchTitles, input.roleVocabulary);
  const add = (event: IntentSignalEvent, person: SignalPerson, roleConflict = false) => {
    addObservedSignal(input.candidates, {
      lead: {
        name: person.name,
        title: !fits(person.title) && fits(person.headline) ? person.headline : person.title,
        linkedInUrl: person.linkedInUrl,
        company: person.company,
        location: person.location,
      },
      signalType: event.trigger,
      evidence: event.evidence,
      roleConflict,
      signalSource: SIGNAL_SOURCE[event.trigger],
      signalText: event.quote || event.text,
      signalUrl: event.url,
      signalObservedAt: event.observedAt,
      // Only a post is the person's own activity. News about their company is not.
      activityObservedAt: event.person ? event.observedAt : undefined,
      leadReason: event.text,
    });
    added += 1;
  };

  for (const search of input.searches) {
    if (!hasRunTime(input.deadline)) break;
    try {
      const events = (await findSignalEvents(search, input.industries, input.daySlot))
        .filter((event) => isRecentEnough(event.observedAt, search.days * 86_400_000));
      for (const event of events) {
        if (event.person) add(event, event.person);
      }
      // Unsupported headlines must not spend one of the day's company lookups.
      const supported = events.filter((event) => event.evidence?.length);
      for (const event of companyEventsForDay(supported, search.round)) {
        if (!hasRunTime(input.deadline)) break;
        // By round, like the companies: a slot a day would always pair the same
        // titles with the same industry.
        const people = await findSignalCompanyPeople(event, input.titles, search.round).catch(async (error) => {
          input.onFailure();
          await logSourceError(input.agent, `Signal "${INTENT_SIGNAL_LABELS[search.trigger]}" (${event.company?.name})`, error);
          return [];
        });
        const conflicts = conflictingExecutives(people);
        // Everyone who could qualify. The places per company are handed out
        // after the profile check, or three people who fail it would use up a
        // company with a fourth who passes.
        const buyers = people
          .filter((person) => fits(person.title))
          .filter((person) =>
            matchesTargetLocation(person.location, input.targetLocations) &&
            !isLocationBlocked(person.location, input.blockedCountries),
          )
          // Prefer known matches. A blank location can still be resolved by enrichment.
          .sort((a, b) => Number(Boolean(b.location)) - Number(Boolean(a.location)));
        for (const person of buyers) add(event, person, conflicts.has(person.linkedInUrl));
      }
    } catch (error) {
      input.onFailure();
      await logSourceError(
        input.agent,
        `Signal "${INTENT_SIGNAL_LABELS[search.trigger]}" (${search.subject})`,
        error,
      );
    }
  }
  return added;
}

export async function enrichLinkedInLead(account: LinkedInAccount, lead: Partial<Lead>) {
  const { profile, openedBy } = await lookupLeadProfile(account, lead);
  return profile ? withCompanyFacts(openedBy, mergeLead(lead, profile)) : lead;
}

/** Adds what the employer's LinkedIn page says: its industry and its size. */
async function withCompanyFacts(accountId: string, lead: Partial<Lead>): Promise<Partial<Lead>> {
  const facts = lead.company
    ? await retrieveLinkedInCompanyEvidence({ accountId, companyName: lead.company })
    : null;
  if (!facts) return lead;
  return {
    ...lead,
    summary: [lead.summary, facts.text].filter(Boolean).join("\n"),
    profileContext: lead.profileContext
      ? { ...lead.profileContext, experience: [facts.text, ...lead.profileContext.experience] }
      : lead.profileContext,
  };
}

type LeadLookup = {
  // Null when no account could open the profile: today's views are used up, or
  // LinkedIn did not answer.
  profile: Partial<Lead> | null;
  // The account that opened it.
  openedBy: string;
  currentJobs: { title: string; company: string }[];
  // LinkedIn has no such person any more.
  gone: boolean;
  // LinkedIn refuses every account, so nobody can be looked up for now.
  refused: boolean;
  // Views this took out of the accounts' daily allowance, failed ones included.
  views: number;
};

async function lookupLeadProfile(
  account: LinkedInAccount,
  lead: Partial<Lead>,
  // Accounts LinkedIn refused earlier in this run. The next person would get
  // the same answer and cost another view.
  refusedAccounts = new Set<string>(),
): Promise<LeadLookup> {
  const lookup: LeadLookup = { profile: null, openedBy: "", currentJobs: [], gone: false, refused: false, views: 0 };
  // Public identifiers are stable across connected accounts. Provider ids can
  // come from a different workspace-owned account when people-search fallback
  // is used, so prefer the public profile slug for enrichment on the agent's
  // selected outreach account.
  const identifier = getPublicIdentifier(lead.linkedInUrl) || lead.providerProfileId;
  if (!identifier) return lookup;

  const workspaceAccounts = await listLinkedInAccounts(account.workspaceId);
  const enrichmentAccounts = [
    account,
    ...workspaceAccounts.filter((candidate) => candidate.id !== account.id),
  ];

  for (const enrichmentAccount of enrichmentAccounts) {
    if (refusedAccounts.has(enrichmentAccount.accountId)) continue;
    try {
      const opened = await retrieveLinkedInProfileAndJobs({
        accountId: enrichmentAccount.accountId,
        identifier,
      });
      if (!opened) continue;
      return {
        ...lookup,
        ...opened,
        openedBy: enrichmentAccount.accountId,
        views: lookup.views + 1,
      };
    } catch (error) {
      lookup.views += 1;
      console.error(
        `[people-engine] failed to enrich lead through ${enrichmentAccount.id}:`,
        error,
      );
      if (isAccountRefused(error)) refusedAccounts.add(enrichmentAccount.accountId);
      if (error instanceof LinkedInResponseError && error.errorType === "errors/invalid_recipient") {
        // Nobody under this link, whichever account asks.
        lookup.gone = true;
        return lookup;
      }
    }
  }

  lookup.refused = enrichmentAccounts.every((candidate) => refusedAccounts.has(candidate.accountId));
  return lookup;
}

function applyLinkedInActivity(
  lead: Partial<Lead>,
  evidence: LinkedInActivityEvidence,
  recentPosts: string[],
) {
  const existingContext = lead.profileContext;
  const profileContext = recentPosts.length
    ? {
        about: existingContext?.about || "",
        experience: existingContext?.experience || [],
        education: existingContext?.education || [],
        skills: existingContext?.skills || [],
        certifications: existingContext?.certifications || [],
        projects: existingContext?.projects || [],
        volunteering: existingContext?.volunteering || [],
        languages: existingContext?.languages || [],
        recentPosts,
        capturedAt: nowIso(),
      }
    : existingContext;

  return mergeLead(lead, {
    linkedinActivityAt: evidence.observedAt,
    linkedinActivitySource: evidence.source,
    ...(profileContext ? { profileContext } : {}),
  });
}

async function persistCandidateSignals(agent: Agent, candidate: Candidate) {
  const persisted: LeadSignal[] = [];

  for (const signal of candidate.signals) {
    const result = await upsertLeadSignal({
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      groupId: agent.targetGroupId,
      personKey: candidate.personKey,
      linkedInUrl: signal.lead.linkedInUrl || "",
      providerProfileId: signal.lead.providerProfileId,
      personName: signal.lead.name || "LinkedIn profile",
      personTitle: signal.lead.title || "",
      personCompany: signal.lead.company || "",
      signalType: signal.signalType,
      signalSource: signal.signalSource,
      signalText: signal.signalText,
      signalUrl: signal.signalUrl,
      signalObservedAt: signal.signalObservedAt,
      leadReason: signal.leadReason,
    });

    persisted.push(result.signal);
  }

  return persisted;
}

function intentPassages(signal: ObservedSignal) {
  if (!signal.signalUrl || signal.signalType === "post_reaction") return [];
  if (signal.evidence?.length) return signal.evidence;
  const personalPost = signal.signalType === "new_job" || signal.signalType === "topic_post";
  const words = signal.engagementContext?.commentText ||
    (personalPost && signal.signalText !== signal.leadReason ? signal.signalText : "");
  return words ? [words] : [];
}

function intentEvidence(candidate: Candidate): IntentEvidence[] {
  return candidate.signals.flatMap((signal, signalIndex) =>
    intentPassages(signal).map((passage) => ({
      signalIndex, type: signal.signalType, fact: signal.leadReason,
      passage: passage.slice(0, 500), observedAt: signal.signalObservedAt, url: signal.signalUrl,
    })),
  ).slice(0, 12);
}

function primarySignal(candidate: Candidate) {
  // Prefer competitor/founder comments over cold search hits so the lead stores
  // post+comment context for outreach instead of only a keyword query string.
  const typeStrength: Record<LeadSignalType, number> = {
    // A dated public event is a stronger reason to write than a like (6), and
    // weaker than the person's own comment on a competitor's post (12).
    funding: 10,
    hiring: 10,
    new_job: 10,
    topic_post: 8,
    keyword_search: 4,
    profile_search: 3,
    post_comment: 2,
    post_reaction: 1,
  };
  const strength = (signal: ObservedSignal) => {
    if (isWatchedPostSource(signal.signalSource)) {
      if (signal.signalType === "post_reaction") return 6;
      // Of two comments, the one that asks for something says more. A tenth, so
      // it only ever decides between comments.
      if (signal.signalType === "post_comment") {
        return 12 + Math.min(commentBuyingIntentScore(signal.engagementContext?.commentText || ""), 9) / 10;
      }
    }
    return typeStrength[signal.signalType];
  };
  return candidate.signals.reduce<ObservedSignal | undefined>(
    (best, signal) => (!best || strength(signal) > strength(best) ? signal : best),
    undefined,
  );
}

function directSignalEvidence(signal: ObservedSignal) {
  if (
    signal.signalType === "keyword_search" &&
    signal.signalSource.endsWith("authored post")
  ) {
    return signal.signalText;
  }
  return "";
}

function candidatePriority(
  candidate: Candidate,
  targetTitles: string[],
  targetLocations: string[],
  roleVocabulary: string[],
  productKeywords: string[] = [],
) {
  // Location-scoped people search must outrank global keyword-post noise.
  const signalWeight = candidate.signals.reduce((total, signal) => {
    let weight = discoverySignalPriority(signal);
    if (
      weight > 0 &&
      signal.signalType === "post_comment" &&
      signal.engagementContext?.commentText
    ) {
      weight += commentBuyingIntentScore(
        signal.engagementContext.commentText,
        productKeywords,
      );
    }
    return total + weight;
  }, 0);
  // Stronger boost when title matches the agent's own configured titles.
  const titleWeight = matchesTargetTitle(candidate.lead.title || "", targetTitles, roleVocabulary)
    ? 8
    : 0;
  // Prefer candidates already known in-region so enrichment budget is not spent
  // guessing on blank-location post engagers.
  const locationWeight =
    candidate.lead.location && matchesTargetLocation(candidate.lead.location, targetLocations)
      ? 4
      : 0;
  const peopleSearchHits = candidate.signals.filter((signal) =>
    isLocationScopedPeopleSignal(signal),
  ).length;
  return (
    signalWeight +
    titleWeight +
    titleMatchPriority(candidate.lead.title || "", targetTitles) +
    locationWeight +
    Math.max(0, peopleSearchHits - 1) * 2
  );
}

/** Present wrong-country locations fail. Blank is kept only for people-search hits. */
function failsLocationGate(
  location: string | undefined,
  targetLocations: string[],
  signals: Array<{ signalType: string; signalSource: string }>,
  options?: { allowBlankForEnrichment?: boolean },
) {
  if (!targetLocations.length) return false;
  const trimmed = location?.trim() || "";
  if (!trimmed) {
    if (options?.allowBlankForEnrichment) return false;
    // Location-parameter / title search already scoped the pool. Blank profile
    // locations are common and should not burn the whole run as "out of region".
    return !signals.some((signal) => isLocationScopedPeopleSignal(signal));
  }
  return !matchesTargetLocation(trimmed, targetLocations);
}

function sourceKey(kind: PeopleEngineSource["kind"], value: string) {
  // cleanId keeps Latin letters only, so without the text itself every Chinese
  // or Russian title would be the same place in the rotation.
  return `${kind}:${/[^\x00-\x7f]/.test(value) ? value.trim().toLowerCase() : cleanId(value)}`;
}

// What a run is for. When this changes while it is going on, the user has asked
// for something else.
function runPurpose({ mode, prompt, filters, signalSources, targetGroupId, linkedInAccountId }: Agent) {
  return JSON.parse(JSON.stringify({ mode, prompt, filters, signalSources, targetGroupId, linkedInAccountId }));
}

function isCompanyEvent({ signalType }: { signalType?: LeadSignalType }) {
  return signalType === "funding" || signalType === "hiring";
}

const NOTHING_FOUND = {
  candidates: 0,
  signalsObserved: 0,
  leadsAdded: 0,
  existingQualifiedLeads: 0,
  existingRejected: 0,
  lowScoreCandidates: 0,
  outOfRegionCandidates: 0,
  activeCandidates: 0,
  activityUnverifiable: 0,
  timeBudgetExpired: false,
  filterCapReached: false,
  // When searching for people is worth trying again, or 0 when it works.
  searchPausedUntil: 0,
  // The agent card says so.
  searchProblem: undefined as Agent["searchProblem"],
  deadLinks: [] as string[],
  // Everything was read and everyone found was judged.
  finished: false,
};

export async function runPeopleEngineForAgent(input: {
  agent: Agent;
  account: LinkedInAccount;
  profile: ProductProfile | null;
  // Workspace time zone: the daily lead filter cap resets at its local midnight.
  timezone: string | undefined;
  initialLeadTarget?: number;
  dailyLeadLimit?: number;
  // 0-based discovery attempt for this local day. Rotates which country a
  // title/keyword search hits so refill runs are not stuck on one market.
  locationSlot?: number;
  backfeedEnabled?: boolean;
  // How many of the workspace's lead filters this agent may use today.
  leadFilterPart?: number;
}) {
  const runStartedAt = Date.now();
  const deadline = runStartedAt + PEOPLE_ENGINE_RUN_MS;
  const dailyLeadLimit = Math.min(
    input.dailyLeadLimit ?? DEFAULT_DAILY_QUALIFIED_LEAD_CAP,
    DEFAULT_DAILY_QUALIFIED_LEAD_CAP,
  );
  const enrichmentLimit = DEFAULT_MAX_ENRICHMENTS_PER_RUN;
  // Steal-customers agents only harvest commenters under competitor/founder
  // posts. Other discovery agents use title/keyword search and never steal.
  const stealOnly = isStealCustomersAgent(input.agent);
  // A Steal agent stores what My Product said on the day it was made. Use what
  // it says now, or the agent goes on looking for buyers of the old product.
  const agent =
    input.agent.mode === "steal_customers" && productProfileIsReadyForSteal(input.profile)
      ? { ...input.agent, ...targetingFromProductProfile(input.profile) }
      : input.agent;
  // A signals agent saves only people who carry an intent signal the user
  // ticked. It keeps its ICP but runs no cold title or keyword search.
  const triggers = stealOnly ? [] : agentSignalTriggers(agent);
  const signalAgent = triggers.length > 0;
  const searchesPeople = !stealOnly && !signalAgent;
  const product = signalAgent ? intentProduct(input.profile) : null;
  if (signalAgent && !product) {
    throw new Error("Describe your product in Workspace before running Intent Signals.");
  }
  const sources: AgentSignalSources = agent.signalSources || {
    competitorUrls: [],
    founderUrls: [],
    keywords: [],
  };
  // Steal has no geo ICP form. Comment actors often ship blank location, and
  // falling back to My Product preferredLocations would hard-drop the whole
  // pool before product-fit scoring. Classic agents keep agent filters first,
  // then product preferred locations.
  const targetLocations = stealOnly
    ? []
    : agentTargetLocations(agent, input.profile);

  // LinkedIn can pause people search on an account for hours. Until it is worth
  // trying again on one of them, a run would only find nobody.
  const searchAccounts = await listLinkedInAccounts(agent.workspaceId).catch(() => [input.account]);
  const peopleSearchPausedUntil = () => {
    const until = searchAccounts.map((account) => linkedInPeopleSearchPausedUntil(account.accountId));
    return until.length && until.every(Boolean) ? Math.min(...until) : 0;
  };

  // What the last run left. Only read here, and replaced when this one ends: a
  // run that a deploy cuts short leaves it as it was.
  const left = await readDiscoveryBacklog<Candidate>(agent.id);
  // What was asked for, per kind of search it belongs to.
  const asked: Record<string, string[]> = {
    people: [JSON.stringify([agent.prompt, agent.filters, targetLocations])],
    comments: [...sources.competitorUrls, ...sources.founderUrls],
    topic_post: sources.keywords,
    hiring: sources.hiringRoles || [],
  };
  const askedBefore: Record<string, string[]> = left.targeting ? JSON.parse(left.targeting) : asked;
  // Something new on a list takes nothing away from those found by the rest.
  const isStillAsked = (kind: string) =>
    (askedBefore[kind] ?? []).every((item) => asked[kind].includes(item));
  // People an earlier page showed were judged against the old request, so a
  // changed one starts its searches from the top.
  const progress: LinkedInSearchProgress = isStillAsked("people") ? left.searches : {};

  if (searchesPeople && !left.people.length && peopleSearchPausedUntil()) {
    return { ...NOTHING_FOUND, searchPausedUntil: peopleSearchPausedUntil(), searchProblem: "paused" as const };
  }

  // A run can take 15 minutes. One that goes on after the user paused, edited
  // or deleted the agent spends their LinkedIn allowance on people they no
  // longer want. Not knowing is no reason to stop.
  let stopReason: "" | "deleted" | "paused" | "changed" = "";
  const stillWanted = async () => {
    if (stopReason) return false;
    const current = await getAgent(agent.workspaceId, agent.id).catch(() => undefined);
    if (current === undefined) return true;
    if (!current) stopReason = "deleted";
    else if (current.status === "paused") stopReason = "paused";
    else if (!isDeepStrictEqual(runPurpose(current), runPurpose(input.agent))) stopReason = "changed";
    return !stopReason;
  };

  // Countries blocked in Settings apply to every agent, steal-customers too.
  const blockedCountries = await getBlockedCountryKeys(agent.workspaceId);
  const blockedNames = [...blockedCountries.countries].sort();
  const existingLeads = await listLeads(agent.workspaceId, undefined, 5000);
  const existingLeadIds = new Set<string>();
  const existingLeadsById = new Map<string, Lead>();
  const existingByProviderId = new Map<string, Lead>();
  const existingByUrl = new Map<string, Lead>();
  for (const lead of existingLeads) {
    rememberLead(existingLeadIds, existingLeadsById, existingByProviderId, existingByUrl, lead);
  }
  const knownLead = (lead: Partial<Lead>) =>
    findKnownLead(existingLeadsById, existingByProviderId, existingByUrl, agent.workspaceId, lead);
  // Page past every saved workspace lead, regardless of agent or group.
  const groupLeadKeys = new Set(
    existingLeads
      .flatMap((lead) => profileSearchKeys(lead)),
  );
  // People Jev already rejected anywhere in this workspace. Searches page past
  // them like saved leads, and the scoring loop skips them before a profile
  // view or a Jev call is spent on them again. Without the search half, a
  // mature agent's results were mostly people it had already turned down.
  const wasRejected = await loadWorkspaceLeadRejections(agent.workspaceId).catch((error) => {
    console.error(
      "[people-engine] load lead rejections failed:",
      error instanceof Error ? error.message : error,
    );
    return () => false;
  });
  const skipRejected = (lead: Partial<Lead>) => wasRejected(personKeyFromLead(lead));
  const criteria = await planPeopleSearch(agent);

  const sourceKeywords = getSourceKeywords(agent, criteria);
  const searchTitles = getSearchTitles(agent, input.profile, criteria);
  const companySize = stealOnly ? null : requestedCompanySize([agent.prompt, ...agent.filters.keywords]);
  // Steal has no title ICP: My Product buyerTitles must not hard-drop commenters
  // before soft product-fit scoring runs.
  const matchTitles = stealOnly
    ? []
    : unique([
        ...searchTitles,
        ...expandedTargetTitles(agent, input.profile),
      ]);
  // The domain's own title words, so a lead whose title shares no wording with
  // the target list ("Dispatcher" against "Logistics Coordinator") is still
  // recognized as someone who performs the work.
  const roleVocabulary = criteria.roleVocabulary;
  // Asked again for everyone waiting before each source and each post.
  const titleAnswers = new Map<string, boolean>();
  const matchesTitle = (title: string) => {
    const answer = titleAnswers.get(title) ?? matchesTargetTitle(title, matchTitles, roleVocabulary);
    titleAnswers.set(title, answer);
    return answer;
  };
  // Backfeed looks for people who comment or post. Not for a leads-only agent:
  // nobody invites its leads, and the agents of an account share its views. And
  // not in an agent's first run, which a new customer sits and watches: there
  // the views go to opening people, so the list shows where they work.
  const lookFor = input.backfeedEnabled && searchesPeople && !agent.leadsOnly && agent.peopleEngineCursor
    ? await groupsToLookFor(agent.workspaceId).catch(() => null)
    : null;
  // What this run may still take of the account's daily views to read posts.
  let readsLeft = lookFor?.size ? await readsPerRun(agent, input.account.accountId).catch(() => 0) : 0;
  const payForPost = async () => {
    if (readsLeft <= 0 || !(await takePostRead(input.account.accountId))) return false;
    readsLeft -= 1;
    return true;
  };
  // Healthy Classic searches can fill the pool in two queries, but restricted
  // accounts sometimes return only three profiles and no pagination cursor.
  // Let those runs refill from more rotated sources, while stopping as soon as
  // there are enough candidates to use the bounded profile-view budget.
  const sourceLimit = 16;
  const qualifiedLeadTarget = Math.min(
    input.initialLeadTarget ?? dailyLeadLimit,
    dailyLeadLimit,
  );
  // *2, not *3: the extra hundred candidates were never scored because
  // collection ate the 15-minute budget. A smaller pool that actually reaches
  // scoring is what fills the daily target.
  const candidatePoolTarget = Math.max(qualifiedLeadTarget * 2, 24);
  const locationSlot = input.locationSlot ?? 0;

  // Recheck saved work too. The user may have changed signals since the
  // previous run, and collection time is never proof of a recent reaction.
  const keepSelectedSignals = (candidate: Candidate) => {
    // Someone a search found stays who they are. A comment gets old.
    if (searchesPeople) {
      return candidate.signals.some((signal) =>
        isLocationScopedPeopleSignal(signal) ||
        isRecentEnough(signal.signalObservedAt, LINKEDIN_ACTIVITY_WINDOW_DAYS * 86_400_000));
    }
    candidate.signals = candidate.signals.filter((signal) => {
      // A comment someone waited a week with is as stale as one found today.
      if (stealOnly) return isRecentEnough(signal.signalObservedAt, STEAL_MAX_COMMENT_AGE_MS);
      const type = signal.signalType;
      if (isWebSignalTrigger(type)) {
        return triggers.includes(type) &&
          isRecentEnough(signal.signalObservedAt, SIGNAL_WINDOW_DAYS[type] * 86_400_000);
      }
      return triggers.includes("competitor_engagement") &&
        (type === "post_comment" || type === "post_reaction") &&
        (signal.signalSource.startsWith("competitor ") || signal.signalSource.startsWith("employee/founder ")) &&
        isRecentEnough(signal.activityObservedAt, STEAL_MAX_POST_AGE_MS);
    });
    return candidate.signals.length > 0;
  };

  // People waiting since an earlier run go first, so what this run finds about
  // them is added to them. Once something was taken off a list, any signal of
  // that kind may come from it.
  const candidates = new Map<string, Candidate>();
  for (const candidate of left.people) {
    candidate.signals = candidate.signals.filter(({ signalType }) =>
      isStillAsked(signalType === "post_comment" || signalType === "post_reaction" ? "comments" : signalType));
    if (keepSelectedSignals(candidate)) candidates.set(candidate.personKey, candidate);
  }
  const waiting = new Set(candidates.keys());

  // Two signals can give one person two titles, such as their job at a company
  // in the news and the slogan over their post. One that fits is enough.
  const titlesOf = (candidate: Candidate) =>
    [candidate.lead.title, ...candidate.signals.map((signal) => signal.lead.title)]
      .flatMap((title) => title?.trim() ? [title] : []);
  // Why someone will not be looked at, as far as the search card tells.
  const cardProblem = (candidate: Candidate) => {
    const { location } = candidate.lead;
    if (wasRejected(candidate.personKey) || knownLead(candidate.lead)) return "processed";
    // Missing title: keep and let enrichment + scoring decide.
    // Present title: accept any expanded buyer-function match, not only
    // the narrow titles the user typed on day one.
    const titles = titlesOf(candidate);
    if (titles.length && !titles.some(matchesTitle)) return "title";
    if (
      failsLocationGate(location, targetLocations, candidate.signals, { allowBlankForEnrichment: true }) ||
      isLocationBlocked(location, blockedCountries)
    ) return "location";
    return "";
  };

  // Stop collecting while there is still time to enrich and score. Hitting
  // candidatePoolTarget with 90 seconds left is how runs died at 5-20 leads.
  const shouldKeepCollecting = () => {
    if (!hasRunTime(deadline)) return false;
    let pool = 0;
    let toJudge = 0;
    for (const candidate of candidates.values()) {
      if (cardProblem(candidate)) continue;
      // Someone still without a known location waits for a free profile view,
      // which most days do not have. Meanwhile the searches have to go on.
      if (waiting.has(candidate.personKey) &&
        failsLocationGate(candidate.lead.location, targetLocations, candidate.signals)) continue;
      toJudge += 1;
      // A title that only comes near the one asked for qualifies half as often
      // as a close match (people-engine-ranking.ts). Such people waiting from
      // earlier runs must not keep this one from finding better ones.
      if (
        !waiting.has(candidate.personKey) || !matchTitles.length ||
        titleMatchPriority(candidate.lead.title || "", matchTitles)
      ) pool += 1;
    }
    if (pool >= candidatePoolTarget) return false;
    const reserve = toJudge >= Math.min(qualifiedLeadTarget, 24)
      ? QUALIFY_RESERVE_MS
      : toJudge * QUALIFY_ONE_MS;
    return deadline - STOP_BUFFER_MS - Date.now() >= reserve;
  };
  const sourceQueue: PeopleEngineSource[] = stealOnly
    ? buildPeopleEngineSourceQueue({
        competitorUrls: sources.competitorUrls,
        founderUrls: sources.founderUrls,
        titles: [],
        keywords: [],
        titleLimit: 0,
        keywordLimit: 0,
        sourceKey,
      })
    : buildPeopleEngineSourceQueue({
        // Competitor comment stealing is a dedicated agent type now. A signals
        // agent reads competitor posts only when that signal is ticked, and
        // its engagers still have to match the agent's titles and locations.
        competitorUrls: triggers.includes("competitor_engagement") ? sources.competitorUrls : [],
        founderUrls: triggers.includes("competitor_engagement") ? sources.founderUrls : [],
        titles: signalAgent ? [] : searchTitles,
        keywords: signalAgent ? [] : sourceKeywords,
        titleLimit: searchTitles.length,
        keywordLimit: sourceKeywords.length,
        sourceKey,
      });
  const sourceRun = planPeopleEngineSourceRun(
    sourceQueue,
    agent.peopleEngineCursor?.sourceKey,
    sourceLimit,
  );
  // Steal Customers: rank posts with concrete product language from My Product
  // (features, pains, use cases, domain tokens) rather than the seller's brand
  // name or long marketing sentences that never appear on competitor threads.
  const relevanceKeywords = stealOnly
    ? buildStealProductTerms({
        profile: input.profile,
        extraPhrases: [
          ...criteria.keywords,
          ...criteria.postKeywords,
          ...agent.filters.keywords,
        ],
      })
    : unique([
        ...sourceKeywords,
        ...criteria.keywords,
        ...criteria.postKeywords,
        ...criteria.useCases,
        ...(input.profile?.keywords || []),
        ...(input.profile?.painPoints || []),
        input.profile?.companyName || "",
      ]);

  // Once a day is enough for the user's own posts: whoever engages with them is
  // still there tomorrow, and each read is LinkedIn traffic on their account.
  const readsOwnPosts = searchesPeople && locationSlot === 0;
  const ownProfile = readsOwnPosts || stealOnly || triggers.includes("competitor_engagement")
    ? await retrieveOwnLinkedInProfile(input.account.accountId).catch(() => null)
    : null;
  const reading: PostReading = {
    agent,
    account: input.account,
    candidates,
    stealMode: stealOnly,
    productKeywords: relevanceKeywords,
    seenPosts: new Set(),
    // The user's replies under a post do not make them their own lead.
    skipPeople: new Set(ownProfile ? profileSearchKeys(ownProfile) : []),
    keepCollecting: shouldKeepCollecting,
    missedSome: false,
    // A run can end before it reaches every link, so what is known stays.
    deadLinks: new Set(agent.deadLinks?.filter((url) => asked.comments.includes(url))),
    searchPaused: () => Boolean(peopleSearchPausedUntil()),
  };
  const searching: PeopleSearching = {
    agent,
    account: input.account,
    candidates,
    targetLocations,
    excludeKeys: groupLeadKeys,
    skipProfile: skipRejected,
    locationSlot,
    progress,
    outcome: { shown: 0, ended: false },
  };

  // People who recently engaged with the sender's own posts are warm,
  // provider-resolved, and provably active. They still pass every title,
  // location, enrichment, and fit gate below before becoming leads.
  if (readsOwnPosts && hasRunTime(deadline)) {
    // Read even when enough people are waiting: these are the warmest of all.
    await collectFromConnectedAccountPosts(
      { ...reading, keepCollecting: () => hasRunTime(deadline) },
      { ownProfile, targetLocations },
    );
  }

  // False once LinkedIn refused the account (signed out, rate limited): every
  // further source would get the same answer.
  let answered = true;

  // Read even when enough people are waiting, like the user's own posts.
  const topic = lookFor?.has("topic") && hasRunTime(deadline) &&
      !linkedInPeopleSearchPausedUntil(input.account.accountId) && (await stillWanted())
    ? await nextTopic(agent, input.profile?.keywords || []).catch(() => "")
    : "";
  if (topic && (await takeTopicRead(input.account.accountId))) {
    readsLeft -= 1;
    // The user comments under posts about their own product too.
    const own = ownProfile ?? (await retrieveOwnLinkedInProfile(input.account.accountId).catch(() => null));
    answered = await collectFromTopic(
      {
        ...reading,
        stealMode: true,
        productKeywords: buildStealProductTerms({ profile: input.profile }),
        skipPeople: new Set(own ? profileSearchKeys(own) : []),
        keepCollecting: () => hasRunTime(deadline),
      },
      topic,
      payForPost,
    );
  }

  // Web signals come before any LinkedIn reading: they are quick, bounded,
  // and spend none of the account's search allowance.
  let signalHits = 0;
  if (signalAgent && hasRunTime(deadline)) {
    const daySlot = Math.floor(runStartedAt / 86_400_000);
    signalHits = await collectFromIntentSignals({
      agent,
      candidates,
      searches: buildSignalSearches({
        triggers,
        titles: agent.filters.titles,
        industries: agent.filters.industries,
        locations: targetLocations,
        keywords: sources.keywords,
        hiringRoles: sources.hiringRoles || [],
        daySlot,
      }),
      industries: agent.filters.industries,
      targetLocations,
      blockedCountries,
      titles: searchTitles,
      matchTitles,
      roleVocabulary,
      daySlot,
      deadline,
      onFailure: () => {
        reading.missedSome = true;
      },
    });
  }

  let searched = false;

  // When company size is binding, source inside companies that LinkedIn has
  // already filtered to that exact headcount band. These candidates are added
  // first so the limited profile-view budget is spent on the strongest pool.
  // Steal-customers and signals agents skip this: it is a cold search.
  if (answered && searchesPeople && companySize && shouldKeepCollecting()) {
    answered = await collectFromCompanyFilteredSearch(searching, {
      titles: searchTitles,
      industries: criteria.industries,
      companySize,
    });
  }

  for (const { source, nextSource } of sourceRun) {
    if (!answered || !shouldKeepCollecting() || !(await stillWanted())) break;

    if (nextSource) {
      // false = agent doc gone (deleted mid-run). Stop discovery: further
      // cursor/status writes would also no-op, and leads would orphan to a
      // deleted sourceAgentId with no group owner left.
      const cursorSaved = await updateAgentPeopleEngineCursor(agent.id, nextSource.key);
      if (!cursorSaved) {
        stopReason = "deleted";
        break;
      }
    }

    if (source.kind === "title") {
      searched = true;
      answered = await collectFromTitle(searching, source.value);
    } else if (source.kind === "keyword") {
      searched = true;
      answered = await collectFromKeyword(searching, source.value);
    } else {
      answered = await collectFromLinkedInSource(reading, {
        sourceUrl: source.value,
        sourceKind: source.kind,
      });
    }
  }

  // Fail loud when classic people search contributed nothing. That is the
  // primary geo-targeted path; silent empty runs previously hid behind post
  // noise. A paused search and one that has run out of new people are not that.
  const { shown, ended } = searching.outcome;
  const showedNobody = searched && answered && !shown && !ended && !stopReason && !peopleSearchPausedUntil();
  if (showedNobody) {
    await logAutomationRun({
      workspaceId: agent.workspaceId,
      kind: "people_engine",
      status: "error",
      message:
        `Agent ${agent.id}: people search returned 0 profiles across title/keyword sources` +
        `${targetLocations.length ? ` (locations: ${targetLocations.join(", ")})` : ""}. ` +
        `Trying title-matched post authors.`,
    }).catch((error) => {
      console.error("[people-engine] failed to log empty people search:", error);
    });

    // Classic people search can return HTTP 200 with an empty set while posts
    // still work. Title-matched post authors carry real provider ids.
    if (hasRunTime(deadline) && matchTitles.length) {
      await collectFromRolePostAuthors({
        agent,
        account: input.account,
        candidates,
        titles: matchTitles,
        roleVocabulary,
        excludeKeys: groupLeadKeys,
        limit: input.initialLeadTarget ? 12 : 20,
      });
    }
  }

  // Steal agents also search recent product/competitor discussion posts (not
  // only the competitor company feed) so commenters on viral product threads
  // still surface when the company page itself is quiet.
  if (stealOnly) {
    const competitorLabels = unique(
      [...sources.competitorUrls, ...sources.founderUrls]
        .map((url) => parseLinkedInSource(url)?.label || "")
        .filter(Boolean),
    );
    const stealQueries = buildStealPostSearchQueries({
      competitorLabels,
      productKeywords: relevanceKeywords,
      limit: 10,
    });
    for (const query of stealQueries) {
      if (!answered || !shouldKeepCollecting() || !(await stillWanted())) break;
      const sourceLabel = `competitor discussion "${query}"`;
      try {
        const posts = await searchLinkedInPosts({
          accountId: input.account.accountId,
          keywords: query,
          limit: STEAL_KEYWORD_POST_FETCH_LIMIT,
        });
        await collectEngagersFromPosts(reading, {
          posts,
          sourceLabel,
          fallbackUrl: "",
          postLimit: STEAL_KEYWORD_POST_LIMIT,
          writersMayBuy: true,
        });
      } catch (error) {
        reading.missedSome ||= isTemporaryFailure(error);
        await logSourceError(agent, sourceLabel, error);
        answered = !isAccountRefused(error);
      }
    }
  }

  const readEverything = answered && !reading.missedSome && !stopReason && shouldKeepCollecting();

  let leadsAdded = 0;
  let signalsObserved = 0;
  let lowScoreCandidates = 0;
  let outOfRegionCandidates = 0;
  let skippedPostNoise = 0;
  let anonymousDropped = 0;
  let titleFiltered = 0;
  let views = 0;
  let activeCandidates = 0;
  let activityUnverifiable = 0;
  let unsupportedSignals = 0;
  let unconfirmedEmployers = 0;
  let fullCompanies = 0;
  let timeBudgetExpired = false;
  let filterCapReached = false;
  let knownRejected = 0;

  // Process only new workspace identities. People still waiting are ranked
  // together with this run's finds: on a day the lead filter cap stops the run
  // early, the filters it does get go to the likeliest qualifiers found so
  // far, not to whoever was left over first. Ties keep the waiting first.
  const freshCandidates: Candidate[] = [];
  for (const candidate of candidates.values()) {
    if (!keepSelectedSignals(candidate)) continue;
    const titles = titlesOf(candidate);
    const title = titles.find(matchesTitle);
    if (titles.length && !title) {
      titleFiltered += 1;
      continue;
    }
    if (title) candidate.lead = { ...candidate.lead, title };
    // Defense in depth: never enrich pure keyword-post reactors/authors.
    // Steal-customers only use competitor/founder engagers, which pass this.
    if (!stealOnly && isUnscopedKeywordPostEngagement(candidate.signals)) {
      skippedPostNoise += 1;
      continue;
    }
    if (knownLead(candidate.lead)) continue;
    freshCandidates.push(candidate);
  }

  const priorities = new Map(
    freshCandidates.map((candidate) => [
      candidate,
      candidatePriority(candidate, matchTitles, targetLocations, roleVocabulary, relevanceKeywords) +
        // Whoever commented or posted lately goes ahead of everyone else.
        (lookFor?.size && /comment|post/.test(recentLinkedInActivityFromSignals(candidate.signals)?.source ?? "") ? 100 : 0),
    ]),
  );
  const queue = freshCandidates.sort(
    (left, right) => priorities.get(right)! - priorities.get(left)!,
  );
  // Whoever got no score before goes behind the others. In front, the same few
  // would end every run for as long as scoring gives no answer.
  queue.sort((left, right) => (left.unanswered || 0) - (right.unanswered || 0));

  // Verdicts and views of this run, for the memory every later run reads.
  let newRejections = new Map<string, string>();
  const saveVerdicts = async () => {
    const verdicts = newRejections;
    newRejections = new Map();
    await saveLeadRejections(agent, verdicts).catch((error) => {
      console.error(
        "[people-engine] save lead rejections failed:",
        error instanceof Error ? error.message : error,
      );
    });
  };
  // Judged under another of this person's links, so the memory above does not
  // know them by this one yet.
  const wasProcessed = async (candidate: Candidate, lead: Partial<Lead>) => {
    const processed = await wasWorkspaceLeadProcessed(agent.workspaceId, lead).catch(() => false);
    if (processed) newRejections.set(candidate.personKey, "processed");
    return processed;
  };

  // What an event is remembered by. One round is reported by many papers, some
  // of them only next month, and a company can raise again.
  const raisesSeen = new Set<string>();
  const raiseKey = (event: string) => JSON.stringify(["raise", agent.id, event]);
  const eventKey = (signal: ObservedSignal) => {
    if (signal.signalType !== "funding") return `${signal.signalType} ${signal.signalUrl}`;
    const [now, before] = [0, SIGNAL_WINDOW_DAYS.funding].map((days) =>
      `funding ${companyNameKey(signal.lead.company || "")} ` +
      new Date(Date.parse(signal.signalObservedAt) - days * 86_400_000).toISOString().slice(0, 7));
    return raisesSeen.has(before) || wasRejected(raiseKey(before)) ? before : now;
  };
  // The companies in the news this agent already has people from, by LinkedIn's
  // name and by the one in the news ("Acme raised", "Acme is hiring").
  const companiesReached = existingLeads
    .filter((lead) =>
      lead.sourceAgentId === agent.id &&
      isCompanyEvent(lead) &&
      isRecentEnough(lead.signalObservedAt, COMPANY_EVENT_MS))
    .map((lead) => [lead.company, (lead.leadReason || "").split(/ raised | is hiring: /)[0]].map(companyNameKey));
  // How many people were judged on an event, in this run or an earlier one. A
  // colleague is judged on the same news about the same company, so after a few
  // the rest would only cost profile views.
  const judgedOn = new Map<string, number>();
  const judgedKey = (event: string, count: number) =>
    JSON.stringify(["judged on event", agent.id, product, agent.prompt, agent.filters, event, count]);
  const countJudged = (event: string) => {
    let count = judgedOn.get(event) ?? 0;
    while (count < PEOPLE_PER_COMPANY && wasRejected(judgedKey(event, count + 1))) count += 1;
    return count;
  };
  const rememberJudged = (candidate: Candidate) => {
    for (const event of new Set(candidate.signals.filter(isCompanyEvent).map(eventKey))) {
      const count = countJudged(event) + 1;
      judgedOn.set(event, count);
      newRejections.set(judgedKey(event, count), "judged");
    }
  };
  const hasPlace = (signal: ObservedSignal) => {
    const company = companyNameKey(signal.lead.company || "");
    return countJudged(eventKey(signal)) < PEOPLE_PER_COMPANY &&
      companiesReached.filter((names) => names.includes(company)).length < PEOPLE_PER_COMPANY;
  };

  // First queue position this run did not finish, for the next one.
  let stoppedAt = Infinity;
  // People this run could not finish with, for reasons that are not theirs.
  const unfinished: Candidate[] = [];
  const tryAgainLater = (candidate: Candidate) => {
    candidate.failures = (candidate.failures || 0) + 1;
    if (candidate.failures < MAX_FAILURES) unfinished.push(candidate);
  };
  let unansweredInARow = 0;
  let unansweredScores = 0;
  const refusedAccounts = new Set<string>();

  let postsChecked = 0;
  let foundPosting = 0;
  // The last post of someone a search found, unless it is over 30 days old.
  const lastPost = async (lead: Partial<Lead>) => {
    const { accountId } = input.account;
    // By member id: under a public name it costs a profile view on top.
    const identifier = lead.providerProfileId;
    if (!lookFor?.has("poster") || !identifier || !(await payForPost())) return null;
    postsChecked += 1;
    try {
      const posts = await listLinkedInPostsForProfile({ accountId, identifier, limit: 3 });
      const dated = posts.map((post) => ({ url: getLinkedInPostUrl(post), createdAt: getLinkedInPostCreatedAtRaw(post) }));
      const activity = recentLinkedInActivityFromPosts(dated);
      const last = activity && dated.find(({ createdAt }) => Date.parse(createdAt) === Date.parse(activity.observedAt));
      return last ? { url: last.url, activity } : null;
    } catch (error) {
      // One answer like this is enough, so the run reads nobody else's posts.
      readsLeft = 0;
      if (isAccountRefused(error)) refusedAccounts.add(accountId);
      await logSourceError(agent, "Posts of people a search found", error);
      return null;
    }
  };

  for (const [index, candidate] of queue.entries()) {
    if (leadsAdded >= qualifiedLeadTarget || views >= enrichmentLimit) {
      stoppedAt = index;
      break;
    }
    if (!hasRunTime(deadline)) {
      timeBudgetExpired = true;
      stoppedAt = index;
      break;
    }
    if (newRejections.size >= VERDICTS_PER_SAVE) await saveVerdicts();
    if (wasRejected(candidate.personKey) || await wasProcessed(candidate, candidate.lead)) {
      knownRejected += 1;
      continue;
    }

    let persistedSignals: LeadSignal[] = [];
    try {
      persistedSignals = await persistCandidateSignals(agent, candidate);
    } catch (error) {
      // One bad signal payload (Firestore INVALID_ARGUMENT, etc.) must not
      // mark the whole agent Error and stop discovery for the day, nor cost
      // the person their place: the signals are also saved on the lead.
      console.error(
        "[people-engine] persist signals failed:",
        error instanceof Error ? error.message : error,
      );
    }
    signalsObserved += persistedSignals.length;

    // Apply location before both new-lead and existing-lead paths. Otherwise a
    // known lead could be adopted into a new group without passing the same
    // deterministic location requirement as a newly discovered person.
    if (cardProblem(candidate) === "location") {
      outOfRegionCandidates += 1;
      continue;
    }

    // Recent engagement remains valuable evidence and is persisted when the
    // source supplies it. Cold people-search results must not be discarded
    // merely because the profile has no public post in the last 30 days:
    // posting is optional on LinkedIn and the posts endpoint frequently cannot
    // verify it. Title, location, provider identity, enrichment, and fit scoring
    // remain the qualification gates below.
    const activity = recentLinkedInActivityFromSignals(candidate.signals);
    if (activity) {
      activeCandidates += 1;
      candidate.lead = applyLinkedInActivity(candidate.lead, activity, []);
    } else {
      activityUnverifiable += 1;
    }

    // Saved since the queue was made, as someone found twice under two links.
    if (knownLead(candidate.lead)) continue;

    // A bare reaction or a headline cannot justify spending a profile view.
    if (signalAgent) {
      candidate.signals = candidate.signals.filter((signal) => intentPassages(signal).length);
      if (!candidate.signals.length) {
        unsupportedSignals += 1;
        continue;
      }
      candidate.signals = candidate.signals.filter((signal) => !isCompanyEvent(signal) || hasPlace(signal));
      if (!candidate.signals.length) {
        fullCompanies += 1;
        continue;
      }
    }

    // The same person comes back run after run: from another search, or because
    // an article counts for two weeks. Once a profile view has turned them down,
    // do not spend another unless the agent asks for something else or, for
    // Intent Signals, there is a new event.
    // Until 2026-12-27 a comment had to state a need. The mark gives those turned
    // down for that one more look.
    const ruleMark = signalAgent && candidate.signals.some(({ signalType }) => signalType === "post_comment")
      ? ["comment is reason enough"]
      : [];
    const viewKey = JSON.stringify([
      agent.id, candidate.personKey, product, agent.prompt, agent.filters, matchTitles, targetLocations, blockedNames,
      signalAgent ? candidate.signals.map(eventKey).sort() : [], ...ruleMark,
    ]);
    // Where someone lives and works is the same for every agent and wording. An
    // announced job is not on the profile yet, so there only the event counts.
    const placeKey = JSON.stringify(["place", candidate.personKey, targetLocations]);
    const jobKey = signalAgent ? viewKey : JSON.stringify(["job", candidate.personKey, matchTitles]);
    const countryKey = (country: string) => JSON.stringify(["country", candidate.personKey, country]);
    if ([viewKey, placeKey, jobKey, ...blockedNames.map(countryKey)].some(wasRejected)) {
      knownRejected += 1;
      continue;
    }

    if (!(await stillWanted())) {
      stoppedAt = index;
      break;
    }

    // To find out who posts, people a search shows are judged on their search
    // card first and the views go to reading their posts. The card names no
    // company, so not while the agent asks for a size or Settings block a
    // company. Nor, while the run has reads left, when the headline is a slogan.
    const onCard = Boolean(
      lookFor?.has("poster") && !activity && !companySize && !blockedCountries.companies?.size &&
      candidate.lead.title && candidate.lead.location &&
      (readsLeft <= 0 || titleMatchPriority(candidate.lead.title, matchTitles)),
    );

    // Signals above are already persisted; bound the costly part (live profile
    // views) so a high-candidate run can't rack up account-risking view counts.
    let lookup: LeadLookup;
    try {
      lookup = await lookupLeadProfile(input.account, onCard ? {} : candidate.lead, refusedAccounts);
    } catch (error) {
      // Provider blips on one profile must not fail the whole agent run.
      console.error(
        "[people-engine] enrich failed:",
        error instanceof Error ? error.message : error,
      );
      tryAgainLater(candidate);
      continue;
    }
    views += lookup.views;
    readsLeft -= lookup.views;
    for (const signal of candidate.signals) {
      if (signal.signalType !== "funding") continue;
      raisesSeen.add(eventKey(signal));
      newRejections.set(raiseKey(eventKey(signal)), "raise");
    }
    if (lookup.refused) {
      // Judging everyone on their search card alone would turn people down for
      // good because of a sign-out or a rate limit. They wait instead.
      await logSourceError(agent, "Profile lookup", new Error("LinkedIn refused every connected account. The people found wait for the next run."));
      stoppedAt = index;
      break;
    }
    const { profile, currentJobs } = lookup;
    const rememberView = (key = viewKey) => {
      if (profile || lookup.gone) newRejections.set(key, "viewed");
    };
    // Nobody could open the profile, so what the card leaves out is not known yet.
    const isUnseen = !profile && !lookup.gone;
    const waitForProfile = () => {
      if (lookup.views) tryAgainLater(candidate);
      // Today's views are used up, which is no failure of theirs.
      else unfinished.push(candidate);
    };
    // LinkedIn's own search showed this person a moment ago, so a regular
    // agent still judges them on their card. Someone from the web index who is
    // not on LinkedIn cannot be written to.
    if (signalAgent && lookup.gone) {
      anonymousDropped += 1;
      rememberView();
      continue;
    }
    const roleChecked = Boolean(profile?.title && profile.company);
    let enrichedLead: Partial<Lead> = profile ? mergeLead(candidate.lead, profile) : candidate.lead;
    if (activity) {
      enrichedLead = applyLinkedInActivity(enrichedLead, activity, []);
    }

    // A cached employer can be stale. Keep independent signals for the
    // same person if their current profile contradicts the company event.
    // Someone with two jobs shows one company, so every current job counts.
    const employers = currentJobs.map((job) => job.company).filter(Boolean);
    const hasNoJob = !currentJobs.length && Boolean(profile?.profileContext?.experience?.length);
    if (signalAgent) {
      candidate.signals = candidate.signals.filter((signal) => {
        if (!isCompanyEvent(signal)) return true;
        if (hasNoJob || (signal.roleConflict && !roleChecked)) return false;
        const company = signal.lead.company || "";
        return employers.length
          ? employers.some((employer) => couldBeSameCompany(company, employer))
          : !enrichedLead.company || couldBeSameCompany(company, enrichedLead.company);
      });
    }
    const primary = primarySignal(candidate);
    if (!primary) {
      unconfirmedEmployers += 1;
      rememberView();
      continue;
    }
    // Someone who just announced a new job often has not changed their profile
    // yet. Until it lists that job, their own post says what it is.
    const announcement = isCompanyEvent(primary)
      ? undefined
      : candidate.signals.find((signal) => signal.signalType === "new_job");
    const announced = announcement?.lead;
    // A comment can be the stronger reason while the news names the job.
    const event = isCompanyEvent(primary) ? primary.lead : announced || candidate.signals.find(isCompanyEvent)?.lead;
    const eventJob = event && currentJobs.find((job) => couldBeSameCompany(event.company || "", job.company));
    const eventCompany = eventJob?.company || announced?.company;
    if (eventCompany) enrichedLead = { ...enrichedLead, company: eventCompany };

    // After live enrichment, re-check the current role against the agent titles.
    // A headline is often a slogan, so the job at the company shown counts too,
    // and the title of an event's person when the profile lists no job at all.
    const jobsShown = currentJobs.filter((job) => couldBeSameCompany(job.company, enrichedLead.company || ""));
    // Promoted inside the same company, the profile still shows the old job
    // there. The role has to be the one in the post: "VP" is no other job than
    // "VP Engineering" on the profile, and a headline can be older than both.
    const newRole = announced?.title?.trim() || "";
    const isPromotion = Boolean(newRole && eventJob) && announcement!.leadReason.includes(newRole) &&
      !eventJob!.title.toLowerCase().includes(newRole.toLowerCase());
    const titles = [
      announced && (eventJob?.title || announced.title),
      isPromotion && newRole,
      enrichedLead.title,
      ...(jobsShown.length ? jobsShown : currentJobs.slice(0, 1)).map((job) => job.title),
      ...(currentJobs.length ? [] : candidate.signals.filter(isCompanyEvent).map((signal) => signal.lead.title)),
    ].flatMap((title) => title && title.trim() ? [title] : []);
    // Scoring checks the title again without the role vocabulary, so a title
    // that passes there as well comes first.
    const askedTitles = expandedTargetTitles(agent, null);
    const title =
      (askedTitles.length ? titles.find((item) => matchesTargetTitle(item, askedTitles)) : "") ||
      titles.find(matchesTitle);
    if (titles.length && !title) {
      titleFiltered += 1;
      rememberView(jobKey);
      continue;
    }
    if (!titles.length && isUnseen) {
      waitForProfile();
      continue;
    }
    if (title) enrichedLead = { ...enrichedLead, title };

    // Enrichment can resolve a profile to the anonymized "LinkedIn Member"
    // placeholder; drop it here so an uncontactable lead is never saved.
    if (isAnonymousLinkedInProfile(enrichedLead)) {
      anonymousDropped += 1;
      rememberView();
      continue;
    }

    // Present location must match targets. Blank location is allowed only for
    // people-search hits (LinkedIn often omits city on otherwise valid profiles).
    if (isLocationBlocked(enrichedLead.location, blockedCountries)) {
      outOfRegionCandidates += 1;
      if (profile) rememberView(countryKey(resolveLeadCountry(enrichedLead.location)!));
      continue;
    }
    // Comments and posts do not say where someone lives.
    const isPlaceUnknown = isUnseen && !enrichedLead.location?.trim();
    const mayBeBlocked = isPlaceUnknown && blockedNames.length > 0 && !targetLocations.length;
    if (mayBeBlocked || failsLocationGate(enrichedLead.location, targetLocations, candidate.signals)) {
      if (isPlaceUnknown) {
        waitForProfile();
        continue;
      }
      outOfRegionCandidates += 1;
      // A search in the right place may still find someone whose profile names none.
      rememberView(enrichedLead.location?.trim() ? placeKey : viewKey);
      continue;
    }

    if (knownLead(enrichedLead)) {
      rememberView();
      continue;
    }

    // An announced job counts as seen once the profile lists it too.
    const roleSeen = roleChecked && (!announced || Boolean(eventJob && eventJob.title === enrichedLead.title));
    const evidence = signalAgent ? intentEvidence(candidate) : [];
    // A weak signal can recur across runs. Reconsider it only when the
    // product, the role or the evidence changes. Storage hashes this key.
    const signalKey = signalAgent ? JSON.stringify([
      agent.id, candidate.personKey, product, enrichedLead.title, enrichedLead.company, roleSeen, evidence, ...ruleMark,
    ]) : "";
    if (signalKey && wasRejected(signalKey)) {
      knownRejected += 1;
      rememberView();
      continue;
    }
    if (profile) enrichedLead = await withCompanyFacts(lookup.openedBy, enrichedLead);
    let score: Awaited<ReturnType<typeof scoreLeadForProduct>> | undefined;
    try {
      score = await scoreLeadForProduct(
        {
          ...enrichedLead,
          // A LinkedIn keyword query returning this person is only a sourcing
          // hint. It is not their profile text and must never masquerade as
          // direct evidence when profile enrichment is unavailable.
          summary: enrichedLead.summary || directSignalEvidence(primary),
          signalType: primary.signalType,
          signalSource: primary.signalSource,
          signalText: primary.signalText,
          signalUrl: primary.signalUrl,
          leadReason: primary.leadReason,
          engagementContext: primary.engagementContext,
        },
        input.profile,
        agent,
        input.timezone,
        signalAgent ? { evidence, roleChecked: roleSeen } : undefined,
        input.leadFilterPart,
      );
    } catch (error) {
      if (error instanceof LeadFilterCapReached) {
        filterCapReached = true;
        stoppedAt = index;
        break;
      }
      console.error(
        "[people-engine] score failed for new candidate:",
        error instanceof Error ? error.message : error,
      );
    }

    // No answer says nothing about the person. Counting it as a low score lost
    // everyone a run had found whenever scoring was down.
    if (!score || score.unscored === "unavailable") {
      unansweredScores += 1;
      candidate.unanswered = (candidate.unanswered || 0) + 1;
      if (candidate.unanswered < MAX_UNANSWERED) unfinished.push(candidate);
      unansweredInARow += 1;
      if (unansweredInARow < MAX_UNANSWERED_IN_A_ROW) continue;
      await logSourceError(agent, "Lead scoring", new Error("no answer three times in a row. The people found wait for the next run."));
      stoppedAt = index + 1;
      break;
    }
    unansweredInARow = 0;

    if (score.unscored === "processed") {
      knownRejected += 1;
      await wasProcessed(candidate, enrichedLead);
      continue;
    }

    if (score.fitScore < QUALIFIED_SCORE_THRESHOLD ||
        (signalAgent && !score.qualified)) {
      rememberJudged(candidate);
      if (score.questionKey) newRejections.set(signalKey || candidate.personKey, score.questionKey);
      if (signalAgent || !score.questionKey) rememberView();
      lowScoreCandidates += 1;
      continue;
    }
    // Someone a search found fits, so whether they post is worth a read. Who
    // does goes ahead of the others, and nobody does that on a search card: they
    // come next in this run, are opened, and are judged again with their company.
    const post = activity ? null : await lastPost(enrichedLead);
    if (post) {
      foundPosting += 1;
      Object.assign(primary, {
        signalSource: `${primary.signalSource}${ALSO_POSTS}`,
        signalUrl: post.url || primary.signalUrl,
        signalObservedAt: post.activity.observedAt,
        activityObservedAt: post.activity.observedAt,
      });
      if (onCard && await releaseWorkspaceLead(agent.workspaceId, enrichedLead).then(() => true, () => false)) {
        queue.splice(index + 1, 0, candidate);
        continue;
      }
      enrichedLead = applyLinkedInActivity(enrichedLead, post.activity, []);
    }
    const firstSignal = score.signalIndex === undefined ? primary : candidate.signals[score.signalIndex];
    if (signalAgent) {
      persistedSignals = persistedSignals.filter((signal) =>
        signal.signalType === firstSignal.signalType && signal.signalUrl === firstSignal.signalUrl);
    }

    enrichedLead = mergeLead(enrichedLead, {
      summary:
        score.summary || enrichedLead.summary || directSignalEvidence(firstSignal),
    });

    let lead: Lead;
    try {
      lead = await upsertLead(agent.workspaceId, agent.targetGroupId, {
        ...enrichedLead,
        fitScore: score.fitScore,
        intent: score.intent,
        scoreReasons: [...score.scoreReasons, firstSignal.leadReason],
        sourceAgentId: agent.id,
        signalType: firstSignal.signalType,
        signalSource: firstSignal.signalSource,
        signalText: firstSignal.signalText,
        signalUrl: firstSignal.signalUrl,
        signalObservedAt: firstSignal.signalObservedAt,
        leadReason: firstSignal.leadReason,
        engagementContext: firstSignal.engagementContext,
      }, agent);
    } catch (error) {
      // Nested undefined / invalid profileContext from enrichment used to throw
      // Firestore INVALID_ARGUMENT and mark the agent Error with 0 leads saved.
      console.error(
        "[people-engine] upsert lead failed:",
        error instanceof Error ? error.message : error,
      );
      // Scoring marked this person as done. Undo that, or nobody gets them.
      await releaseWorkspaceLead(agent.workspaceId, enrichedLead).catch((releaseError) => {
        console.error(
          "[people-engine] release lead failed:",
          releaseError instanceof Error ? releaseError.message : releaseError,
        );
      });
      tryAgainLater(candidate);
      continue;
    }

    rememberJudged(candidate);
    rememberLead(existingLeadIds, existingLeadsById, existingByProviderId, existingByUrl, lead);
    // Another agent saved them first and keeps them.
    if (!lead.groupIds.includes(agent.targetGroupId) || lead.sourceAgentId !== agent.id) continue;
    await Promise.all(
      persistedSignals.map((signal) =>
        markLeadSignalPromoted(signal.id, {
          leadId: lead.id,
          fitScore: score.fitScore,
        }).catch((error) => {
          console.error(
            "[people-engine] mark signal promoted failed:",
            error instanceof Error ? error.message : error,
          );
        }),
      ),
    );
    if (isCompanyEvent(firstSignal)) {
      companiesReached.push([firstSignal.lead.company || "", lead.company].map(companyNameKey));
    }
    const fromTopic = topicOfSource(firstSignal.signalSource);
    if (fromTopic) {
      await topicBroughtLead(agent, fromTopic).catch((error) => {
        console.error("[people-engine] note topic failed:", error instanceof Error ? error.message : error);
      });
    }
    leadsAdded += 1;
  }

  await saveVerdicts();

  // Hand everyone this run did not finish with to the next one, together with
  // where its searches stopped: they do not show these people again for weeks.
  const leftover = [...unfinished, ...queue.slice(stoppedAt)];
  await stillWanted();
  if (stopReason !== "deleted") {
    try {
      const saved = await saveDiscoveryBacklog(agent, {
        people: leftover,
        searches: progress,
        targeting: JSON.stringify(asked),
      });
      if (leftover.length) {
        console.log(
          `[people-engine] agent ${agent.id}: ${saved} of ${leftover.length} people saved for the next run` +
            `${filterCapReached ? " (lead filter cap reached)" : ""}.`,
        );
      }
    } catch (error) {
      console.error(
        "[people-engine] save discovery backlog failed:",
        error instanceof Error ? error.message : error,
      );
    }
  }

  // Persist the funnel counters: "the agent finds no leads" is only
  // diagnosable when each run says where its candidates died.
  const summary = {
    workspaceId: agent.workspaceId,
    kind: "people_engine",
    status: "completed",
    message:
      `Agent ${agent.id}: ${candidates.size - waiting.size} candidates` +
      `${waiting.size ? ` and ${waiting.size} waiting from earlier runs` : ""} -> ${leadsAdded} new leads ` +
      `(${lowScoreCandidates} new leads rejected, ${knownRejected} skipped as already processed, ` +
      `${outOfRegionCandidates} out of region, ${views} profile views spent` +
      `, people search hits: ${searching.outcome.shown}` +
      (searching.failed ? ", LinkedIn search failed" : "") +
      (unansweredScores ? `, scoring unavailable: ${unansweredScores}` : "") +
      `${signalAgent ? `, intent signal hits: ${signalHits}` : ""}` +
      (signalAgent ? `, missing evidence: ${unsupportedSignals}, role or employer conflicts: ${unconfirmedEmployers}, companies with enough people: ${fullCompanies}` : "") +
      `, skipped post noise: ${skippedPostNoise}` +
      `, title filtered: ${titleFiltered}` +
      `, anonymous/unresolved: ${anonymousDropped}` +
      `, recent activity confirmed: ${activeCandidates}` +
      `, recent activity not observed: ${activityUnverifiable}` +
      (lookFor ? `, posts checked: ${postsChecked}, of them posting: ${foundPosting}` : "") +
      `, left for the next run: ${leftover.length}` +
      `${timeBudgetExpired ? ", stopped at time budget" : ""}` +
      `${stopReason ? `, stopped because the agent was ${stopReason}` : ""}).`,
  } as const;
  // Docker logs get the counts, never the query, profiles or provider response.
  if (isLocalMode()) console.log("[people-engine]", summary.message);
  await logAutomationRun(summary).catch((error) => {
    console.error("[people-engine] failed to log run summary:", error);
  });

  // Past LinkedIn's monthly search cap a free account gets about three people
  // per search, and a paused one nobody, which only looked like "the agent
  // finds no leads". Say why, once a day per account.
  for (const account of searchAccounts) {
    const name = account.displayName || "a connected LinkedIn account";
    const notices: string[] = [];
    if (takeLinkedInSearchLimitNotice(account.accountId, runStartedAt)) {
      notices.push(
        `LinkedIn's monthly search limit is reached on ${name}. ` +
          "Until LinkedIn resets it at the start of next month, each search shows only about three people, so agents will find far fewer leads.",
      );
    }
    if (takeLinkedInSearchPauseNotice(account.accountId)) {
      notices.push(
        `LinkedIn has paused people search on ${name}. ` +
          "Agents try again every hour and find no new people through it until LinkedIn lifts the pause.",
      );
    }
    for (const message of notices) {
      await logAutomationRun({
        workspaceId: agent.workspaceId,
        kind: "people_engine",
        status: "error",
        message,
      }).catch((error) => {
        console.error("[people-engine] failed to log search notice:", error);
      });
    }
  }

  // Every account met LinkedIn's monthly search limit.
  const limited = searchesPeople && searchAccounts.length > 0 &&
    searchAccounts.every((account) => linkedInSearchLimitReached(account.accountId, runStartedAt));
  const searchPausedUntil = searchesPeople ? peopleSearchPausedUntil() : 0;

  return {
    ...NOTHING_FOUND,
    candidates: candidates.size,
    signalsObserved,
    leadsAdded,
    lowScoreCandidates,
    outOfRegionCandidates,
    activeCandidates,
    activityUnverifiable,
    timeBudgetExpired,
    filterCapReached,
    searchPausedUntil,
    searchProblem: !leadsAdded && unansweredScores ? "scoring" as const
      : searchPausedUntil ? "paused" as const
      : limited ? "limited" as const
      : !leadsAdded && !shown && searching.failed ? "failed" as const
      : !showedNobody || searching.failed ? undefined
      : linkedInPeopleSearchPausedUntil(input.account.accountId) ? "paused" as const
      : "empty" as const,
    deadLinks: [...reading.deadLinks],
    finished: readEverything && !leftover.length,
  };
}
