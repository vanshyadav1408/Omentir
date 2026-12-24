import "server-only";

import {
  listLeads,
  listLinkedInAccounts,
  loadWorkspaceLeadRejections,
  logAutomationRun,
  markLeadSignalPromoted,
  saveDiscoveryBacklog,
  saveLeadRejections,
  takeDiscoveryBacklog,
  updateAgentPeopleEngineCursor,
  upsertLead,
  upsertLeadSignal,
} from "./data";
import { cleanId, normalizeLinkedInProfileUrl, nowIso } from "./firebase";
import { wasWorkspaceLeadProcessed } from "./workspace-lead-history";
import { agentTargetLocations, matchesTargetLocation, searchableLocationNames } from "./geo";
import { getBlockedCountryKeys } from "./blacklist";
import { isLocationBlocked } from "../exclusions";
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
  listLinkedInPostComments,
  listLinkedInPostReactions,
  listLinkedInPostsForProfile,
  normalizeLinkedInActor,
  profileSearchKeys,
  retrieveLinkedInProfile,
  retrieveLinkedInCompanyEvidence,
  retrieveOwnLinkedInProfile,
  searchLinkedInEmployeesAtCompany,
  searchLinkedInPosts,
  searchLinkedInProfiles,
  searchLinkedInProfilesAtCompanies,
  takeLinkedInSearchLimitNotice,
} from "./linkedin";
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
  selectStealPosts,
  shouldKeepStealComment,
  sortPostsByRelevance,
  STEAL_MAX_POST_AGE_MS,
} from "../competitor-engagement";
import { buildStealProductTerms } from "../steal-customers-targeting";
import {
  recentLinkedInActivityFromPosts,
  recentLinkedInActivityFromSignals,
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
// Competitor/founder pages: pull enough recent posts that product launches and
// demo threads are still in the window, then rank by product keywords.
const SOURCE_POST_LIMIT = 8;
const STEAL_SOURCE_POST_LIMIT = 10;
const STEAL_POST_FETCH_LIMIT = 20;
// Per competitor company: employees whose posts we scan (not added as leads).
const STEAL_EMPLOYEES_PER_COMPANY = 10;
// Recent posts per employee whose comments we scan for buyers.
const STEAL_EMPLOYEE_POST_LIMIT = 4;
const POST_ENGAGER_LIMIT = 40;
const STEAL_KEYWORD_POST_LIMIT = 4;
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

function requestedCompanySize(agent: Agent) {
  const target = [agent.prompt, ...agent.filters.keywords].join(" ");
  const match = target.match(
    /(\d{1,6})\s*(?:-|\u2013|\u2014|to)\s*(\d{1,6})\s*(?:employees?|staff|people|personnel)\b/i,
  );
  if (!match) return null;

  const min = Number(match[1]);
  const max = Number(match[2]);
  return Number.isFinite(min) && Number.isFinite(max) && min > 0 && max >= min
    ? { min, max }
    : null;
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
  const filterKeywords = unique([...agent.filters.keywords, ...criteria.keywords]).slice(0, 8);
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
 * People search with per-country location scoping, then safe fallbacks.
 * Multi-country location-id searches often return empty on Classic API; one
 * country at a time plus "Title Country" keyword fallback recovers recall
 * while post-enrich location matching stays the hard geo gate.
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
}): Promise<Partial<Lead>[]> {
  // Searching every target country for every title/keyword turns one agent
  // run into dozens of Classic searches, which regularly exhausts LinkedIn's
  // provider allowance before any profile can be qualified. Spread each
  // independent query across the requested countries instead. The query is
  // stable, so the same role stays in its assigned market while the rotated
  // source queue covers the rest over subsequent runs.
  // Expand regions first: "European Union" is not a LinkedIn location id, and
  // stuffing all 27 members into one search returns empty on Classic.
  const searchLocations = searchableLocationNames(input.targetLocations);
  const locationBatches =
    searchLocations.length > 0
      ? [[
          selectDailyTargetLocation(
            input.title || input.keyword || "people",
            searchLocations,
            Date.now(),
            input.locationSlot,
          )!,
        ]]
      : [[] as string[]];
  const found = new Map<string, Partial<Lead>>();

  const addProfiles = (profiles: Partial<Lead>[]) => {
    for (const profile of profiles) {
      const key = profile.providerProfileId || profile.linkedInUrl || profile.name;
      if (!key || found.has(key)) continue;
      found.set(key, profile);
      if (found.size >= input.limit) break;
    }
  };

  for (const locations of locationBatches) {
    if (found.size >= input.limit) break;

    let profiles = await searchLinkedInProfiles({
      accountId: input.account.accountId,
      criteria: {
        titles: input.title ? [input.title] : [],
        industries: [],
        locations,
        keywords: input.keyword ? [input.keyword] : [],
      },
      limit: input.limit - found.size,
      agent: input.agent,
      excludeKeys: input.excludeKeys,
      skipProfile: input.skipProfile,
    });

    // Location parameter empty: put country into the keyword query.
    if (!profiles.length && locations.length) {
      const query = [input.title, input.keyword, locations[0]].filter(Boolean).join(" ");
      profiles = await searchLinkedInProfiles({
        accountId: input.account.accountId,
        criteria: {
          titles: [],
          industries: [],
          locations: [],
          keywords: [query],
        },
        limit: input.limit - found.size,
        agent: input.agent,
        excludeKeys: input.excludeKeys,
        skipProfile: input.skipProfile,
      });
    }

    addProfiles(profiles);
  }

  // Last resort: unscoped title/keyword search. Location gate after enrich
  // still drops wrong-country profiles; without this, India-network accounts
  // often get zero Classic results for US/UK/AU location ids.
  if (!found.size && input.targetLocations.length) {
    const unscoped = await searchLinkedInProfiles({
      accountId: input.account.accountId,
      criteria: {
        titles: input.title ? [input.title] : [],
        industries: [],
        locations: [],
        keywords: input.keyword ? [input.keyword] : [],
      },
      limit: input.limit,
      agent: input.agent,
      excludeKeys: input.excludeKeys,
      skipProfile: input.skipProfile,
    });
    addProfiles(unscoped);
  }

  return Array.from(found.values()).slice(0, input.limit);
}

function parseLinkedInSource(value: string): ParsedLinkedInSource | null {
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    const parts = url.pathname.split("/").filter(Boolean);
    const companyIndex = parts.findIndex((part) => part === "company" || part === "school");
    const profileIndex = parts.findIndex((part) => part === "in" || part === "pub");
    const index = companyIndex >= 0 ? companyIndex : profileIndex;
    const identifier = index >= 0 ? parts[index + 1] : parts.at(-1);

    if (!identifier) return null;

    return {
      identifier,
      isCompany: companyIndex >= 0,
      // Human-readable slug for lead reasons and keyword post search.
      label: decodeURIComponent(identifier).replace(/[-_]+/g, " "),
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
    existing.signals.push(signal);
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
}) {
  const stealMode = Boolean(input.stealMode);
  const productKeywords = input.productKeywords || [];
  // A reaction cannot supply the passage Intent Signals needs. Fetching likes
  // would also lose the comments above it if that separate request failed.
  const sourceLabel = input.sourceLabel;
  const allowReactions =
    !stealMode && !agentSignalTriggers(input.agent).length &&
    (sourceLabel.startsWith("competitor ") ||
      sourceLabel.startsWith("founder ") ||
      sourceLabel.startsWith("employee/founder ") ||
      sourceLabel.startsWith("employee ") ||
      sourceLabel.startsWith("connected account "));
  const comments = await listLinkedInPostComments({
    accountId: input.account.accountId,
    postId: input.postId,
    limit: POST_ENGAGER_LIMIT,
  });
  const reactions = allowReactions
    ? await listLinkedInPostReactions({
        accountId: input.account.accountId,
        postId: input.postId,
        limit: POST_ENGAGER_LIMIT,
      })
    : [];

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
    if (!lead) continue;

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

  for (const reaction of reactions) {
    const lead = normalizeLinkedInActor(reaction.profile);
    if (!lead) continue;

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

async function collectEngagersFromPosts(input: {
  agent: Agent;
  account: LinkedInAccount;
  candidates: Map<string, Candidate>;
  posts: Awaited<ReturnType<typeof listLinkedInPostsForProfile>>;
  sourceLabel: string;
  fallbackUrl: string;
  stealMode: boolean;
  productKeywords: string[];
  postLimit: number;
}) {
  const posts = input.stealMode
    ? selectStealPosts(input.posts, {
        getText: (post) => getLinkedInPostText(post),
        getCreatedAt: (post) => getLinkedInPostCreatedAtRaw(post) || undefined,
        keywords: input.productKeywords,
        limit: input.postLimit,
      })
    : sortPostsByRelevance(
        input.posts,
        (post) => getLinkedInPostText(post),
        input.productKeywords,
      ).slice(0, input.postLimit);

  for (const post of posts) {
    const postId = getLinkedInPostId(post);
    if (!postId) continue;

    await collectPostEngagers({
      agent: input.agent,
      account: input.account,
      candidates: input.candidates,
      postId,
      postText: getLinkedInPostText(post),
      postUrl: getLinkedInPostUrl(post) || input.fallbackUrl,
      sourceLabel: input.sourceLabel,
      observedAt: getLinkedInPostCreatedAtRaw(post),
      stealMode: input.stealMode,
      productKeywords: input.productKeywords,
    });
  }
}

async function collectFromLinkedInSource(input: {
  agent: Agent;
  account: LinkedInAccount;
  candidates: Map<string, Candidate>;
  sourceUrl: string;
  sourceKind: "competitor" | "founder";
  relevanceKeywords?: string[];
  stealMode?: boolean;
}) {
  const parsed = parseLinkedInSource(input.sourceUrl);
  if (!parsed) {
    await logSourceError(input.agent, input.sourceUrl, new Error("Invalid LinkedIn source URL."));
    return;
  }

  const sourceLabel =
    input.sourceKind === "competitor"
      ? `competitor ${parsed.label}`
      : `employee/founder ${parsed.label}`;
  const stealMode = Boolean(input.stealMode);
  const productKeywords = input.relevanceKeywords || [];

  try {
    // 1) Posts on the company page or the named person profile itself.
    const rawPosts = await listLinkedInPostsForProfile({
      accountId: input.account.accountId,
      identifier: parsed.identifier,
      isCompany: parsed.isCompany,
      limit: stealMode ? STEAL_POST_FETCH_LIMIT : Math.max(SOURCE_POST_LIMIT, 12),
    });
    await collectEngagersFromPosts({
      agent: input.agent,
      account: input.account,
      candidates: input.candidates,
      posts: rawPosts,
      sourceLabel,
      fallbackUrl: input.sourceUrl,
      stealMode,
      productKeywords,
      postLimit: stealMode ? STEAL_SOURCE_POST_LIMIT : SOURCE_POST_LIMIT,
    });

    // 2) Steal + company URL: also find employees at that company, pull their
    // personal posts, and treat commenters on those posts as buyer candidates.
    // Employees themselves are content sources only, not added as leads.
    if (stealMode && parsed.isCompany) {
      const employees = await searchLinkedInEmployeesAtCompany({
        accountId: input.account.accountId,
        companyLabel: parsed.label,
        companyIdentifier: parsed.identifier,
        limit: STEAL_EMPLOYEES_PER_COMPANY,
        agent: input.agent,
      });

      await logAutomationRun({
        workspaceId: input.agent.workspaceId,
        kind: "people_engine",
        status: "completed",
        message:
          `Steal Customers source ${sourceLabel}: ${employees.length} employees found` +
          ` for post scanning (commenters become lead candidates).`,
      }).catch(() => {});

      for (const employee of employees) {
        const employeeId =
          getPublicIdentifier(employee.linkedInUrl) || employee.providerProfileId;
        if (!employeeId) continue;
        if (isAnonymousLinkedInProfile(employee)) continue;

        try {
          const employeePosts = await listLinkedInPostsForProfile({
            accountId: input.account.accountId,
            identifier: employeeId,
            isCompany: false,
            limit: STEAL_EMPLOYEE_POST_LIMIT + 2,
          });
          const employeeLabel =
            `employee ${employee.name || employeeId} @ ${parsed.label}`;
          await collectEngagersFromPosts({
            agent: input.agent,
            account: input.account,
            candidates: input.candidates,
            posts: employeePosts,
            sourceLabel: employeeLabel,
            fallbackUrl: employee.linkedInUrl || input.sourceUrl,
            stealMode: true,
            productKeywords,
            postLimit: STEAL_EMPLOYEE_POST_LIMIT,
          });
        } catch (error) {
          await logSourceError(input.agent, `employee posts ${employeeId}`, error);
        }
      }
    }
  } catch (error) {
    await logSourceError(input.agent, sourceLabel, error);
  }
}

async function collectFromConnectedAccountPosts(input: {
  agent: Agent;
  account: LinkedInAccount;
  candidates: Map<string, Candidate>;
  productKeywords: string[];
  targetLocations: string[];
}) {
  const sourceLabel = "connected account own post";
  try {
    const ownProfile = await retrieveOwnLinkedInProfile(input.account.accountId);
    const ownIdentifier = ownProfile?.providerProfileId || ownProfile?.publicIdentifier;
    if (!ownIdentifier) return;
    if (
      input.targetLocations.length &&
      (!ownProfile.location ||
        !matchesTargetLocation(ownProfile.location, input.targetLocations))
    ) {
      return;
    }
    const posts = await listLinkedInPostsForProfile({
      accountId: input.account.accountId,
      identifier: ownIdentifier,
      limit: 5,
    });
    const recentPosts = posts.filter((post) =>
      recentLinkedInActivityFromPosts([
        { createdAt: getLinkedInPostCreatedAtRaw(post) },
      ]),
    );
    if (!recentPosts.length) return;
    await collectEngagersFromPosts({
      agent: input.agent,
      account: input.account,
      candidates: input.candidates,
      posts: recentPosts,
      sourceLabel,
      fallbackUrl: "",
      stealMode: false,
      productKeywords: input.productKeywords,
      postLimit: 3,
    });
  } catch (error) {
    await logSourceError(input.agent, sourceLabel, error);
  }
}

async function collectFromKeyword(input: {
  agent: Agent;
  account: LinkedInAccount;
  candidates: Map<string, Candidate>;
  keyword: string;
  targetLocations: string[];
  excludeKeys?: Set<string>;
  skipProfile?: (lead: Partial<Lead>) => boolean;
  locationSlot?: number;
}): Promise<number> {
  const sourceLabel = `LinkedIn keyword "${input.keyword}"`;
  let added = 0;

  try {
    // People search only. Keyword post mining (authors + reactors) is global,
    // unscoped, and historically drowned location-targeted discovery.
    const profiles = await searchPeopleForAgentQuery({
      agent: input.agent,
      account: input.account,
      keyword: input.keyword,
      targetLocations: input.targetLocations,
      limit: KEYWORD_PROFILE_LIMIT,
      excludeKeys: input.excludeKeys,
      skipProfile: input.skipProfile,
      locationSlot: input.locationSlot,
    });

    for (const lead of profiles) {
      addObservedSignal(input.candidates, {
        lead,
        signalType: "keyword_search",
        signalSource: sourceLabel,
        signalText: input.keyword,
        signalUrl: lead.linkedInUrl || "",
        signalObservedAt: nowIso(),
        leadReason: `Matched ${sourceLabel}`,
      });
      added += 1;
    }
  } catch (error) {
    await logSourceError(input.agent, sourceLabel, error);
  }

  return added;
}

async function collectFromTitle(input: {
  agent: Agent;
  account: LinkedInAccount;
  candidates: Map<string, Candidate>;
  title: string;
  targetLocations: string[];
  excludeKeys?: Set<string>;
  skipProfile?: (lead: Partial<Lead>) => boolean;
  locationSlot?: number;
}): Promise<number> {
  const sourceLabel = `LinkedIn title "${input.title}"`;
  let added = 0;

  try {
    // Primary path: agent job titles. Discovery is driven by the agent's
    // configured roles, not post engagers or product-only expansion.
    const profiles = await searchPeopleForAgentQuery({
      agent: input.agent,
      account: input.account,
      title: input.title,
      targetLocations: input.targetLocations,
      limit: TITLE_PROFILE_LIMIT,
      excludeKeys: input.excludeKeys,
      skipProfile: input.skipProfile,
      locationSlot: input.locationSlot,
    });

    for (const lead of profiles) {
      addObservedSignal(input.candidates, {
        lead,
        signalType: "profile_search",
        signalSource: sourceLabel,
        signalText: input.title,
        signalUrl: lead.linkedInUrl || "",
        signalObservedAt: nowIso(),
        leadReason: `Job title match: ${input.title}`,
      });
      added += 1;
    }
  } catch (error) {
    await logSourceError(input.agent, sourceLabel, error);
  }

  return added;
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

async function collectFromCompanyFilteredSearch(input: {
  agent: Agent;
  account: LinkedInAccount;
  candidates: Map<string, Candidate>;
  titles: string[];
  industries: string[];
  targetLocations: string[];
  companySize: { min: number; max: number };
  excludeKeys?: Set<string>;
  skipProfile?: (lead: Partial<Lead>) => boolean;
}) {
  const sourceLabel =
    `LinkedIn companies with ${input.companySize.min}-${input.companySize.max} employees`;
  try {
    const profiles = await searchLinkedInProfilesAtCompanies({
      accountId: input.account.accountId,
      titles: input.titles,
      industries: input.industries,
      locations: input.targetLocations,
      companySize: input.companySize,
      limit: COMPANY_FILTERED_PROFILE_LIMIT,
      agent: input.agent,
      excludeKeys: input.excludeKeys,
      skipProfile: input.skipProfile,
    });

    for (const lead of profiles) {
      addObservedSignal(input.candidates, {
        lead,
        signalType: "profile_search",
        signalSource: sourceLabel,
        signalText: sourceLabel,
        signalUrl: lead.linkedInUrl || "",
        signalObservedAt: nowIso(),
        leadReason: `Current employer matched LinkedIn's ${input.companySize.min}-${input.companySize.max} employee company filter`,
      });
    }
  } catch (error) {
    await logSourceError(input.agent, sourceLabel, error);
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
}) {
  let added = 0;
  const add = (event: IntentSignalEvent, person: SignalPerson, roleConflict = false) => {
    addObservedSignal(input.candidates, {
      lead: {
        name: person.name,
        title: person.title,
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
      for (const event of companyEventsForDay(supported, input.daySlot)) {
        if (!hasRunTime(input.deadline)) break;
        const people = await findSignalCompanyPeople(event, input.titles).catch(async (error) => {
          await logSourceError(input.agent, `Signal "${INTENT_SIGNAL_LABELS[search.trigger]}" (${event.company?.name})`, error);
          return [];
        });
        const conflicts = conflictingExecutives(people);
        const buyers = people
          .filter((person) => matchesTargetTitle(person.title, input.matchTitles, input.roleVocabulary))
          .filter((person) =>
            matchesTargetLocation(person.location, input.targetLocations) &&
            !isLocationBlocked(person.location, input.blockedCountries),
          )
          // Prefer known matches. A blank location can still be resolved by enrichment.
          .sort((a, b) => Number(Boolean(b.location)) - Number(Boolean(a.location)))
          .slice(0, PEOPLE_PER_COMPANY);
        for (const person of buyers) add(event, person, conflicts.has(person.linkedInUrl));
      }
    } catch (error) {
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
  const profile = await lookupLeadProfile(account, lead);
  return profile ? mergeLead(lead, profile) : lead;
}

async function lookupLeadProfile(account: LinkedInAccount, lead: Partial<Lead>) {
  // Public identifiers are stable across connected accounts. Provider ids can
  // come from a different workspace-owned account when people-search fallback
  // is used, so prefer the public profile slug for enrichment on the agent's
  // selected outreach account.
  const identifier = getPublicIdentifier(lead.linkedInUrl) || lead.providerProfileId;
  if (!identifier) return null;

  const workspaceAccounts = await listLinkedInAccounts(account.workspaceId);
  const enrichmentAccounts = [
    account,
    ...workspaceAccounts.filter((candidate) => candidate.id !== account.id),
  ];

  for (const enrichmentAccount of enrichmentAccounts) {
    try {
      const profile = await retrieveLinkedInProfile({
        accountId: enrichmentAccount.accountId,
        identifier,
      });
      if (!profile) continue;

      const companyEvidence = profile.company
        ? await retrieveLinkedInCompanyEvidence({
            accountId: enrichmentAccount.accountId,
            companyName: profile.company,
          })
        : null;
      const enrichedProfile = companyEvidence
        ? {
            ...profile,
            summary: [profile.summary, companyEvidence.text].filter(Boolean).join("\n"),
            profileContext: profile.profileContext
              ? {
                  ...profile.profileContext,
                  experience: [companyEvidence.text, ...profile.profileContext.experience],
                }
              : profile.profileContext,
          }
        : profile;

      return enrichedProfile;
    } catch (error) {
      console.error(
        `[people-engine] failed to enrich lead through ${enrichmentAccount.id}:`,
        error,
      );
    }
  }

  return null;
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
  return candidate.signals.reduce<ObservedSignal | undefined>(
    (best, signal) => {
      const strength = (value: ObservedSignal) => {
        if (
          value.signalType === "post_comment" &&
          (value.signalSource.startsWith("competitor ") ||
            value.signalSource.startsWith("founder ") ||
            value.signalSource.startsWith("employee/founder ") ||
            value.signalSource.startsWith("connected account "))
        ) {
          return 12;
        }
        if (
          value.signalType === "post_reaction" &&
          (value.signalSource.startsWith("competitor ") ||
            value.signalSource.startsWith("founder ") ||
            value.signalSource.startsWith("employee/founder ") ||
            value.signalSource.startsWith("connected account "))
        ) {
          return 6;
        }
        return typeStrength[value.signalType];
      };
      return !best || strength(signal) > strength(best) ? signal : best;
    },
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
  return `${kind}:${cleanId(value)}`;
}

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
  // A signals agent saves only people who carry an intent signal the user
  // ticked. It keeps its ICP but runs no cold title or keyword search.
  const triggers = stealOnly ? [] : agentSignalTriggers(input.agent);
  const signalAgent = triggers.length > 0;
  const product = signalAgent ? intentProduct(input.profile) : null;
  if (signalAgent && !product) {
    throw new Error("Describe your product in Workspace before running Intent Signals.");
  }
  // Steal has no geo ICP form. Comment actors often ship blank location, and
  // falling back to My Product preferredLocations would hard-drop the whole
  // pool before product-fit scoring. Classic agents keep agent filters first,
  // then product preferred locations.
  const targetLocations = stealOnly
    ? []
    : agentTargetLocations(input.agent, input.profile);
  // Countries blocked in Settings apply to every agent, steal-customers too.
  const blockedCountries = await getBlockedCountryKeys(input.agent.workspaceId);
  const candidates = new Map<string, Candidate>();
  const sources: AgentSignalSources = input.agent.signalSources || {
    competitorUrls: [],
    founderUrls: [],
    keywords: [],
  };
  const existingLeads = await listLeads(input.agent.workspaceId, undefined, 5000);
  const existingLeadIds = new Set<string>();
  const existingLeadsById = new Map<string, Lead>();
  const existingByProviderId = new Map<string, Lead>();
  const existingByUrl = new Map<string, Lead>();
  for (const lead of existingLeads) {
    rememberLead(existingLeadIds, existingLeadsById, existingByProviderId, existingByUrl, lead);
    if (!lead.groupIds.includes(input.agent.targetGroupId) || lead.sourceAgentId !== input.agent.id) continue;
  }
  // Page past every saved workspace lead, regardless of agent or group.
  const groupLeadKeys = new Set(
    existingLeads
      .flatMap((lead) => profileSearchKeys(lead)),
  );
  // People Jev already rejected anywhere in this workspace. Searches page past
  // them like saved leads, and the scoring loop skips them before a profile
  // view or a Jev call is spent on them again. Without the search half, a
  // mature agent's results were mostly people it had already turned down.
  const wasRejected = await loadWorkspaceLeadRejections(input.agent.workspaceId).catch((error) => {
    console.error(
      "[people-engine] load lead rejections failed:",
      error instanceof Error ? error.message : error,
    );
    return () => false;
  });
  const skipRejected = (lead: Partial<Lead>) => wasRejected(personKeyFromLead(lead));
  const criteria = await planPeopleSearch(input.agent);

  const sourceKeywords = getSourceKeywords(input.agent, criteria);
  const searchTitles = getSearchTitles(input.agent, input.profile, criteria);
  const companySize = requestedCompanySize(input.agent);
  // Steal has no title ICP: My Product buyerTitles must not hard-drop commenters
  // before soft product-fit scoring runs.
  const matchTitles = stealOnly
    ? []
    : unique([
        ...searchTitles,
        ...expandedTargetTitles(input.agent, input.profile),
      ]);
  // The domain's own title words, so a lead whose title shares no wording with
  // the target list ("Dispatcher" against "Logistics Coordinator") is still
  // recognized as someone who performs the work.
  const roleVocabulary = criteria.roleVocabulary;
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

  const unknownNewCount = () => {
    let count = 0;
    for (const candidate of candidates.values()) {
      // A rejected person will be skipped in scoring, so they must not count
      // toward a full pool and end collection early.
      if (wasRejected(candidate.personKey)) continue;
      if (
        !findKnownLead(
          existingLeadsById,
          existingByProviderId,
          existingByUrl,
          input.agent.workspaceId,
          candidate.lead,
        )
      ) {
        count += 1;
      }
    }
    return count;
  };

  // Stop collecting while there is still time to enrich and score. Hitting
  // candidatePoolTarget with 90 seconds left is how runs died at 5-20 leads.
  const shouldKeepCollecting = () => {
    if (!hasRunTime(deadline)) return false;
    const unknown = unknownNewCount();
    if (unknown >= candidatePoolTarget) return false;
    const remaining = deadline - STOP_BUFFER_MS - Date.now();
    if (remaining < QUALIFY_RESERVE_MS && unknown >= Math.min(qualifiedLeadTarget, 24)) {
      return false;
    }
    return true;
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
    input.agent.peopleEngineCursor?.sourceKey,
    sourceLimit,
  );
  // Steal Customers: rank posts with concrete product language from My Product
  // (features, pains, use cases, domain tokens) rather than the seller's brand
  // name or long marketing sentences that never appear on competitor threads.
  const relevanceKeywords = stealOnly
    ? buildStealProductTerms({
        profile: input.profile,
        agentPrompt: input.agent.prompt,
        extraPhrases: [
          ...criteria.keywords,
          ...criteria.postKeywords,
          ...input.agent.filters.keywords,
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

  // People who recently engaged with the sender's own posts are warm,
  // provider-resolved, and provably active. They still pass every title,
  // location, enrichment, and fit gate below before becoming leads.
  if (!stealOnly && !signalAgent && hasRunTime(deadline)) {
    await collectFromConnectedAccountPosts({
      agent: input.agent,
      account: input.account,
      candidates,
      productKeywords: relevanceKeywords,
      targetLocations,
    });
  }

  // Web signals come before any LinkedIn reading: they are quick, bounded,
  // and spend none of the account's search allowance.
  let signalHits = 0;
  if (signalAgent && hasRunTime(deadline)) {
    const daySlot = Math.floor(runStartedAt / 86_400_000);
    signalHits = await collectFromIntentSignals({
      agent: input.agent,
      candidates,
      searches: buildSignalSearches({
        triggers,
        titles: input.agent.filters.titles,
        industries: input.agent.filters.industries,
        locations: targetLocations,
        keywords: sources.keywords,
        hiringRoles: sources.hiringRoles || [],
        daySlot,
      }),
      industries: input.agent.filters.industries,
      targetLocations,
      blockedCountries,
      titles: searchTitles,
      matchTitles,
      roleVocabulary,
      daySlot,
      deadline,
    });
  }

  // When company size is binding, source inside companies that LinkedIn has
  // already filtered to that exact headcount band. These candidates are added
  // first so the limited profile-view budget is spent on the strongest pool.
  // Steal-customers and signals agents skip this: it is a cold search.
  if (!stealOnly && !signalAgent && companySize && hasRunTime(deadline)) {
    await collectFromCompanyFilteredSearch({
      agent: input.agent,
      account: input.account,
      candidates,
      titles: searchTitles,
      industries: criteria.industries,
      targetLocations,
      companySize,
      excludeKeys: groupLeadKeys,
      skipProfile: skipRejected,
    });
  }

  let peopleSearchHits = 0;
  for (const { source, nextSource } of sourceRun) {
    if (!shouldKeepCollecting()) break;

    if (nextSource) {
      // false = agent doc gone (deleted mid-run). Stop discovery: further
      // cursor/status writes would also no-op, and leads would orphan to a
      // deleted sourceAgentId with no group owner left.
      const cursorSaved = await updateAgentPeopleEngineCursor(input.agent.id, nextSource.key);
      if (!cursorSaved) break;
    }

    if (source.kind === "title") {
      peopleSearchHits += await collectFromTitle({
        agent: input.agent,
        account: input.account,
        candidates,
        title: source.value,
        targetLocations,
        excludeKeys: groupLeadKeys,
        skipProfile: skipRejected,
        locationSlot,
      });
      continue;
    }

    if (source.kind === "keyword") {
      peopleSearchHits += await collectFromKeyword({
        agent: input.agent,
        account: input.account,
        candidates,
        keyword: source.value,
        targetLocations,
        excludeKeys: groupLeadKeys,
        skipProfile: skipRejected,
        locationSlot,
      });
      continue;
    }

    await collectFromLinkedInSource({
      agent: input.agent,
      account: input.account,
      candidates,
      sourceUrl: source.value,
      sourceKind: source.kind,
      relevanceKeywords,
      stealMode: stealOnly,
    });
  }

  // Fail loud when classic people search contributed nothing. That is the
  // primary geo-targeted path; silent empty runs previously hid behind post noise.
  if (!stealOnly && !signalAgent && !peopleSearchHits) {
    await logAutomationRun({
      workspaceId: input.agent.workspaceId,
      kind: "people_engine",
      status: "error",
      message:
        `Agent ${input.agent.id}: people search returned 0 profiles across title/keyword sources` +
        `${targetLocations.length ? ` (locations: ${targetLocations.join(", ")})` : ""}. ` +
        `Trying title-matched post authors, then company sources.`,
    }).catch((error) => {
      console.error("[people-engine] failed to log empty people search:", error);
    });

    // Classic people search can return HTTP 200 with an empty set while posts
    // still work. Title-matched post authors carry real provider ids.
    if (hasRunTime(deadline) && matchTitles.length) {
      peopleSearchHits += await collectFromRolePostAuthors({
        agent: input.agent,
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
  if (stealOnly && hasRunTime(deadline)) {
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
      if (!hasRunTime(deadline)) break;
      try {
        const rawPosts = await searchLinkedInPosts({
          accountId: input.account.accountId,
          keywords: query,
          limit: STEAL_KEYWORD_POST_LIMIT,
        });
        const posts = selectStealPosts(rawPosts, {
          getText: (post) => getLinkedInPostText(post),
          getCreatedAt: (post) => getLinkedInPostCreatedAtRaw(post) || undefined,
          keywords: relevanceKeywords,
          limit: STEAL_KEYWORD_POST_LIMIT,
        });
        for (const post of posts) {
          if (!hasRunTime(deadline)) break;
          const postId = getLinkedInPostId(post);
          if (!postId) continue;
          await collectPostEngagers({
            agent: input.agent,
            account: input.account,
            candidates,
            postId,
            postText: getLinkedInPostText(post),
            postUrl: getLinkedInPostUrl(post) || "",
            sourceLabel: `competitor discussion "${query}"`,
            observedAt: getLinkedInPostCreatedAtRaw(post),
            stealMode: true,
            productKeywords: relevanceKeywords,
          });
        }
      } catch (error) {
        await logSourceError(input.agent, `steal keyword "${query}"`, error);
      }
    }
  }

  let leadsAdded = 0;
  let signalsObserved = 0;
  let lowScoreCandidates = 0;
  let outOfRegionCandidates = 0;
  let skippedPostNoise = 0;
  let anonymousDropped = 0;
  let titleFiltered = 0;
  let enrichments = 0;
  let activeCandidates = 0;
  let activityUnverifiable = 0;
  let unsupportedSignals = 0;
  let unconfirmedEmployers = 0;
  let timeBudgetExpired = false;
  let filterCapReached = false;
  const newRejections = new Map<string, string>();
  let knownRejected = 0;

  // Recheck saved work too. The user may have changed signals since the
  // previous run, and collection time is never proof of a recent reaction.
  const keepSelectedSignals = (candidate: Candidate) => {
    if (!signalAgent) return true;
    candidate.signals = candidate.signals.filter((signal) => {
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
  const allCandidates = Array.from(candidates.values()).filter(keepSelectedSignals);
  titleFiltered = allCandidates.filter(
    (candidate) =>
      candidate.lead.title &&
      matchTitles.length &&
      !matchesTargetTitle(candidate.lead.title, matchTitles, roleVocabulary),
  ).length;

  const eligibleCandidates = allCandidates
    .filter(
      (candidate) =>
        // Missing title: keep and let enrichment + scoring decide.
        // Present title: accept any expanded buyer-function match, not only
        // the narrow titles the user typed on day one.
        !candidate.lead.title ||
        !matchTitles.length ||
        matchesTargetTitle(candidate.lead.title, matchTitles, roleVocabulary),
    )
    .filter((candidate) => {
      // Defense in depth: never enrich pure keyword-post reactors/authors.
      // Steal-customers only use competitor/founder engagers, which pass this.
      if (!stealOnly && isUnscopedKeywordPostEngagement(candidate.signals)) {
        skippedPostNoise += 1;
        return false;
      }
      return true;
    });

  // Process only new workspace identities. Unfinished backlog is ranked
  // together with this run's finds: on a day the lead filter cap stops the run
  // early, the filters it does get go to the likeliest qualifiers found so
  // far, not to whoever was left over first. Ties keep the backlog first.
  const backlog = (await takeDiscoveryBacklog<Candidate>(input.agent.id)).filter(keepSelectedSignals);
  const backlogKeys = new Set(backlog.map((candidate) => candidate.personKey));
  const freshCandidates: Candidate[] = [];
  for (const candidate of [
    ...backlog,
    ...eligibleCandidates.filter((candidate) => !backlogKeys.has(candidate.personKey)),
  ]) {
    const existingLead = findKnownLead(
      existingLeadsById,
      existingByProviderId,
      existingByUrl,
      input.agent.workspaceId,
      candidate.lead,
    );
    if (existingLead) continue;
    freshCandidates.push(candidate);
  }

  const priorities = new Map(
    freshCandidates.map((candidate) => [
      candidate,
      candidatePriority(candidate, matchTitles, targetLocations, roleVocabulary, relevanceKeywords),
    ]),
  );
  const queue = freshCandidates.sort(
    (left, right) => priorities.get(right)! - priorities.get(left)!,
  );
  // First queue position this run did not finish, for the backlog below.
  let stoppedAt = queue.length;
  for (const [index, candidate] of queue.entries()) {
    if (!hasRunTime(deadline)) {
      timeBudgetExpired = true;
      stoppedAt = index;
      break;
    }
    if (wasRejected(candidate.personKey) ||
        await wasWorkspaceLeadProcessed(input.agent.workspaceId, candidate.lead)) {
      knownRejected += 1;
      continue;
    }

    let persistedSignals: LeadSignal[];
    try {
      persistedSignals = await persistCandidateSignals(input.agent, candidate);
    } catch (error) {
      // One bad signal payload (Firestore INVALID_ARGUMENT, etc.) must not
      // mark the whole agent Error and stop discovery for the day.
      console.error(
        "[people-engine] persist signals failed:",
        error instanceof Error ? error.message : error,
      );
      continue;
    }
    signalsObserved += persistedSignals.length;

    // Apply location before both new-lead and existing-lead paths. Otherwise a
    // known lead could be adopted into a new group without passing the same
    // deterministic location requirement as a newly discovered person.
    if (
      failsLocationGate(candidate.lead.location, targetLocations, candidate.signals, {
        allowBlankForEnrichment: true,
      }) ||
      isLocationBlocked(candidate.lead.location, blockedCountries)
    ) {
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

    const existingLead = findKnownLead(
      existingLeadsById,
      existingByProviderId,
      existingByUrl,
      input.agent.workspaceId,
      candidate.lead,
    );
    if (existingLead) continue;

    // A bare reaction or a headline cannot justify spending a profile view.
    if (signalAgent) {
      candidate.signals = candidate.signals.filter((signal) => intentPassages(signal).length);
      if (!candidate.signals.length) {
        unsupportedSignals += 1;
        continue;
      }
    }

    // The same article or post comes back every run for up to two weeks. Once a
    // profile view has turned this person down for it, do not spend another
    // unless the event, the product or the agent's targeting changes.
    const viewKey = signalAgent ? JSON.stringify([
      input.agent.id, candidate.personKey, product, input.agent.prompt, input.agent.filters,
      targetLocations, [...blockedCountries.countries].sort(),
      candidate.signals.map((signal) => `${signal.signalType} ${signal.signalUrl}`).sort(),
    ]) : "";
    if (viewKey && wasRejected(viewKey)) {
      knownRejected += 1;
      continue;
    }

    // Signals above are already persisted; bound the costly part (live profile
    // views) so a high-candidate run can't rack up account-risking view counts.
    let enrichedLead: Partial<Lead>;
    let roleChecked = false;
    let viewed = false;
    const rememberView = () => {
      if (viewKey && viewed) newRejections.set(viewKey, "viewed");
    };
    if (enrichments >= enrichmentLimit) continue;
    enrichments += 1;
    try {
      const profile = await lookupLeadProfile(input.account, candidate.lead);
      viewed = Boolean(profile);
      roleChecked = Boolean(profile?.title && profile.company);
      enrichedLead = profile ? mergeLead(candidate.lead, profile) : candidate.lead;
    } catch (error) {
      // Provider blips on one profile must not fail the whole agent run.
      console.error(
        "[people-engine] enrich failed:",
        error instanceof Error ? error.message : error,
      );
      continue;
    }
    if (activity) {
      enrichedLead = applyLinkedInActivity(enrichedLead, activity, []);
    }

    // A cached employer can be stale. Keep independent signals for the
    // same person if their current profile contradicts the company event.
    if (signalAgent) {
      candidate.signals = candidate.signals.filter((signal) => {
        if (signal.signalType !== "funding" && signal.signalType !== "hiring") return true;
        if (signal.roleConflict && !roleChecked) return false;
        return !enrichedLead.company || couldBeSameCompany(signal.lead.company || "", enrichedLead.company);
      });
    }
    const primary = primarySignal(candidate);
    if (!primary) {
      unconfirmedEmployers += 1;
      rememberView();
      continue;
    }

    // After live enrichment, re-check the current role against the agent titles.
    if (
      !stealOnly &&
      matchTitles.length &&
      enrichedLead.title &&
      !matchesTargetTitle(enrichedLead.title, matchTitles, roleVocabulary)
    ) {
      titleFiltered += 1;
      rememberView();
      continue;
    }

    // Enrichment can resolve a profile to the anonymized "LinkedIn Member"
    // placeholder; drop it here so an uncontactable lead is never saved.
    if (isAnonymousLinkedInProfile(enrichedLead)) {
      anonymousDropped += 1;
      rememberView();
      continue;
    }

    // Present location must match targets. Blank location is allowed only for
    // people-search hits (LinkedIn often omits city on otherwise valid profiles).
    if (
      failsLocationGate(enrichedLead.location, targetLocations, candidate.signals) ||
      isLocationBlocked(enrichedLead.location, blockedCountries)
    ) {
      outOfRegionCandidates += 1;
      rememberView();
      continue;
    }

    const knownLead = findKnownLead(
      existingLeadsById,
      existingByProviderId,
      existingByUrl,
      input.agent.workspaceId,
      enrichedLead,
    );

    if (knownLead) continue;

    if (leadsAdded >= dailyLeadLimit) {
      stoppedAt = index;
      break;
    }

    const evidence = signalAgent ? intentEvidence(candidate) : [];
    // A weak signal can recur across runs. Reconsider it only when the
    // product, the role or the evidence changes. Storage hashes this key.
    const signalKey = signalAgent ? JSON.stringify([
      input.agent.id, candidate.personKey, product, enrichedLead.title, enrichedLead.company, roleChecked, evidence,
    ]) : "";
    if (signalKey && wasRejected(signalKey)) {
      knownRejected += 1;
      continue;
    }
    let score: Awaited<ReturnType<typeof scoreLeadForProduct>>;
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
        input.agent,
        input.timezone,
        signalAgent ? { evidence, roleChecked } : undefined,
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
      lowScoreCandidates += 1;
      continue;
    }

    if (score.fitScore < QUALIFIED_SCORE_THRESHOLD ||
        (signalAgent && !score.qualified)) {
      if (score.questionKey) {
        newRejections.set(signalKey || candidate.personKey, score.questionKey);
        rememberView();
      }
      lowScoreCandidates += 1;
      continue;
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
      lead = await upsertLead(input.agent.workspaceId, input.agent.targetGroupId, {
        ...enrichedLead,
        fitScore: score.fitScore,
        intent: score.intent,
        scoreReasons: [...score.scoreReasons, firstSignal.leadReason],
        sourceAgentId: input.agent.id,
        signalType: firstSignal.signalType,
        signalSource: firstSignal.signalSource,
        signalText: firstSignal.signalText,
        signalUrl: firstSignal.signalUrl,
        signalObservedAt: firstSignal.signalObservedAt,
        leadReason: firstSignal.leadReason,
        engagementContext: firstSignal.engagementContext,
      }, input.agent);
    } catch (error) {
      // Nested undefined / invalid profileContext from enrichment used to throw
      // Firestore INVALID_ARGUMENT and mark the agent Error with 0 leads saved.
      console.error(
        "[people-engine] upsert lead failed:",
        error instanceof Error ? error.message : error,
      );
      lowScoreCandidates += 1;
      continue;
    }

    rememberLead(existingLeadIds, existingLeadsById, existingByProviderId, existingByUrl, lead);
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
    leadsAdded += 1;
    if (input.initialLeadTarget && leadsAdded >= input.initialLeadTarget) {
      stoppedAt = index + 1;
      break;
    }
  }

  await saveLeadRejections(input.agent, newRejections).catch((error) => {
    console.error(
      "[people-engine] save lead rejections failed:",
      error instanceof Error ? error.message : error,
    );
  });

  // Hand unscored work to the next run: everything after a cap stop, plus any
  // carried-over candidates an earlier stop (time budget, daily target) never
  // reached, so taking the backlog up front cannot drop them.
  const leftover = queue
    .slice(stoppedAt)
    .filter((candidate) => filterCapReached || backlogKeys.has(candidate.personKey));
  if (leftover.length) {
    try {
      const saved = await saveDiscoveryBacklog(input.agent, leftover);
      console.log(
        `[people-engine] agent ${input.agent.id}: ${saved} unscored candidates saved for the next run` +
          `${filterCapReached ? " (lead filter cap reached)" : ""}.`,
      );
    } catch (error) {
      console.error(
        "[people-engine] save discovery backlog failed:",
        error instanceof Error ? error.message : error,
      );
    }
  }

  // Persist the funnel counters: "the agent finds no leads" is only
  // diagnosable when each run says where its candidates died.
  await logAutomationRun({
    workspaceId: input.agent.workspaceId,
    kind: "people_engine",
    status: "completed",
    message:
      `Agent ${input.agent.id}: ${candidates.size} candidates -> ${leadsAdded} new leads ` +
      `(${lowScoreCandidates} new leads rejected, ${knownRejected} skipped as already processed, ` +
      `${outOfRegionCandidates} out of region, ${enrichments} profile views spent` +
      `, people search hits: ${peopleSearchHits}` +
      `${signalAgent ? `, intent signal hits: ${signalHits}` : ""}` +
      (signalAgent ? `, missing evidence: ${unsupportedSignals}, role or employer conflicts: ${unconfirmedEmployers}` : "") +
      `, skipped post noise: ${skippedPostNoise}` +
      `, title filtered: ${titleFiltered}` +
      `, anonymous/unresolved: ${anonymousDropped}` +
      `, recent activity confirmed: ${activeCandidates}` +
      `, recent activity not observed: ${activityUnverifiable}` +
      `${timeBudgetExpired ? ", stopped at time budget" : ""}).`,
  }).catch((error) => {
    console.error("[people-engine] failed to log run summary:", error);
  });

  // Past LinkedIn's monthly search cap a free account gets about three people
  // per search, which only looked like "the agent finds no leads". Say why,
  // once a day per account.
  const searchAccounts = await listLinkedInAccounts(input.agent.workspaceId).catch(() => [input.account]);
  for (const account of searchAccounts) {
    if (!takeLinkedInSearchLimitNotice(account.accountId, runStartedAt)) continue;
    await logAutomationRun({
      workspaceId: input.agent.workspaceId,
      kind: "people_engine",
      status: "error",
      message:
        `LinkedIn's monthly search limit is reached on ${account.displayName || "a connected LinkedIn account"}. ` +
        "Until LinkedIn resets it at the start of next month, each search shows only about three people, so agents will find far fewer leads.",
    }).catch((error) => {
      console.error("[people-engine] failed to log search limit notice:", error);
    });
  }

  return {
    candidates: candidates.size,
    signalsObserved,
    leadsAdded,
    existingQualifiedLeads: 0,
    existingRejected: 0,
    lowScoreCandidates,
    outOfRegionCandidates,
    activeCandidates,
    activityUnverifiable,
    timeBudgetExpired,
    filterCapReached,
  };
}
