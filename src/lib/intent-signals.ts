/**
 * Intent signals: a recent public event that gives a reason to write to
 * someone now (their company raised money, it is hiring, they started a new
 * job, they posted about a topic, they engaged with a competitor).
 *
 * A signals agent keeps its ideal customer profile. It saves only people who
 * match that profile AND carry one of the events the user ticked, so the event
 * can be shown on the lead and used as the reason for the first message.
 */
import { formatZonedDate } from "./time-zone";

export const INTENT_SIGNAL_TRIGGERS = [
  "funding",
  "hiring",
  "new_job",
  "topic_post",
  "competitor_engagement",
] as const;
export type IntentSignalTrigger = (typeof INTENT_SIGNAL_TRIGGERS)[number];

/**
 * The triggers found by searching the open web. Competitor engagement is read
 * from LinkedIn posts through the user's own account instead.
 */
export const WEB_SIGNAL_TRIGGERS = ["funding", "hiring", "new_job", "topic_post"] as const;
export type WebSignalTrigger = (typeof WEB_SIGNAL_TRIGGERS)[number];

export const INTENT_SIGNAL_LABELS: Record<IntentSignalTrigger, string> = {
  funding: "Raised funding",
  hiring: "Hiring",
  new_job: "Started a new job",
  topic_post: "Posted about a topic",
  competitor_engagement: "Engaged with a competitor",
};

export function isWebSignalTrigger(value: unknown): value is WebSignalTrigger {
  return (WEB_SIGNAL_TRIGGERS as readonly unknown[]).includes(value);
}

/** Known triggers only, once each, in the order the product lists them. */
export function cleanIntentSignalTriggers(value: unknown): IntentSignalTrigger[] {
  const given = new Set(Array.isArray(value) ? value.map((item) => String(item).trim()) : []);
  return INTENT_SIGNAL_TRIGGERS.filter((trigger) => given.has(trigger));
}

/**
 * The signals an agent looks for. Empty for every agent that is not a signals
 * agent, which is what keeps older agents searching exactly as before.
 */
export function agentSignalTriggers(agent: {
  mode?: string;
  signalSources?: { triggers?: unknown } | null;
}) {
  if (agent.mode === "steal_customers" || agent.mode === "outreach") return [];
  return cleanIntentSignalTriggers(agent.signalSources?.triggers);
}

/**
 * What a classic (ICP) agent stores about signals, whoever sent it: the setup
 * form, REST or MCP. Without ticked signals it is the keyword list every
 * classic agent has always saved. Competitor pages are kept only while the
 * "engaged with a competitor" signal is ticked, so a classic agent never turns
 * into Steal Customers by carrying stray URLs.
 */
export function classicAgentSignalSources(input: {
  competitorUrls?: string[];
  founderUrls?: string[];
  keywords?: string[];
  triggers?: unknown;
  hiringRoles?: string[];
}): {
  competitorUrls: string[];
  founderUrls: string[];
  keywords: string[];
  triggers?: IntentSignalTrigger[];
  hiringRoles?: string[];
} {
  const keywords = input.keywords || [];
  const triggers = cleanIntentSignalTriggers(input.triggers);
  if (!triggers.length) return { competitorUrls: [], founderUrls: [], keywords };
  const watchesCompetitors = triggers.includes("competitor_engagement");
  return {
    competitorUrls: watchesCompetitors ? input.competitorUrls || [] : [],
    founderUrls: watchesCompetitors ? input.founderUrls || [] : [],
    keywords,
    triggers,
    hiringRoles: input.hiringRoles || [],
  };
}

/**
 * What a set of ticked signals still needs before an agent can run. Empty when
 * complete. Each of these would otherwise be a signal that silently finds
 * nobody: hiring with no roles, a topic with no words, competitors with no page.
 */
export function intentSignalSetupError(input: {
  triggers: IntentSignalTrigger[];
  hiringRoles: string[];
  keywords: string[];
  competitorUrls: string[];
  founderUrls: string[];
}) {
  const has = (values: string[]) => values.some((value) => value.trim());
  if (!input.triggers.length) return "Choose at least one signal.";
  if (input.triggers.includes("hiring") && !has(input.hiringRoles)) {
    return "Add at least one role the company is hiring for.";
  }
  if (input.triggers.includes("topic_post") && !has(input.keywords)) {
    return "Add at least one topic people post about.";
  }
  if (
    input.triggers.includes("competitor_engagement") &&
    !has(input.competitorUrls) &&
    !has(input.founderUrls)
  ) {
    return "Add at least one competitor page.";
  }
  return "";
}

export type SignalSearch = {
  trigger: WebSignalTrigger;
  query: string;
  /** How far back a result may be published. */
  days: number;
  /** The value this search was built from (a role, a title, a topic). */
  subject: string;
  /** How often the whole list was asked before, for companyEventsForDay. */
  round: number;
  category?: "news";
  includeDomains?: string[];
  /** Results to ask for. 10 when not set. */
  results?: number;
};

// Without the path, half the results are profile pages, which are no signal.
const LINKEDIN_POSTS = ["linkedin.com/posts"];
// Most people who write about a topic are company pages, live elsewhere or
// sell the same service. Ten posts leave nobody.
const POSTS_PER_TOPIC = 25;

// Job boards whose posts are public pages written by the hiring company.
export const JOB_BOARD_DOMAINS = [
  "greenhouse.io",
  "lever.co",
  "ashbyhq.com",
  "workable.com",
  "personio.com",
  "personio.de",
  "recruitee.com",
  "teamtailor.com",
];

// How far back a signal still counts. A post about a topic goes stale fastest.
export const SIGNAL_WINDOW_DAYS: Record<WebSignalTrigger, number> = {
  funding: 14,
  hiring: 14,
  new_job: 14,
  topic_post: 7,
};

// Web searches per signal per day. Funding and hiring get one because every
// company they find costs two more searches (which company, who works there).
const SEARCHES_PER_DAY: Record<WebSignalTrigger, number> = {
  funding: 1,
  hiring: 1,
  new_job: 2,
  topic_post: 2,
};

/** Companies followed up per funding or hiring search per day. */
export const COMPANIES_PER_SEARCH = 4;
/** People kept per company, so one company is not flooded with messages. */
export const PEOPLE_PER_COMPANY = 3;
// Job titles one people search can ask for and still find the right company.
const TITLES_PER_SEARCH = 4;
const PLACES_PER_SEARCH = 3;

function clean(values: string[] | undefined) {
  return Array.from(new Set((values || []).map((value) => value.trim()).filter(Boolean)));
}

/** `count` values starting at `slot`, wrapping, so a long list is covered over several days. */
function rotated<T>(values: T[], slot: number, count: number) {
  if (values.length <= count) return values;
  const start = ((slot % values.length) + values.length) % values.length;
  return Array.from({ length: count }, (_, index) => values[(start + index) % values.length]);
}

/** The job titles to ask for at a company today, so a long list gets its turn. */
export function titlesForDay(titles: string[], daySlot: number) {
  return rotated(clean(titles), daySlot * TITLES_PER_SEARCH, TITLES_PER_SEARCH);
}

/**
 * The web searches one agent runs for a day. `daySlot` moves through long
 * lists (titles, roles, topics) one step a day, so the same day always asks the
 * same questions and a repeat run can reuse the stored answers.
 */
export function buildSignalSearches(input: {
  triggers: IntentSignalTrigger[];
  titles: string[];
  industries: string[];
  locations: string[];
  keywords: string[];
  hiringRoles: string[];
  daySlot: number;
}): SignalSearch[] {
  const industries = clean(input.industries);
  const locations = clean(input.locations);
  const searches: SignalSearch[] = [];
  // A second list moves on only when the first one is through. If both moved
  // every day, two lists of one length would always meet in the same pairs.
  const roundOf = (list: string[]) => Math.floor(input.daySlot / Math.max(1, list.length));
  const places = (slot: number) => rotated(locations, slot * PLACES_PER_SEARCH, PLACES_PER_SEARCH).join(", ");

  for (const trigger of input.triggers) {
    if (trigger === "funding") {
      const round = roundOf(industries);
      const where = places(round);
      for (const industry of rotated(industries.length ? industries : ["B2B"], input.daySlot, SEARCHES_PER_DAY[trigger])) {
        searches.push({
          trigger,
          query: `${industry} company raises funding round${where ? `, ${where}` : ""}`,
          days: SIGNAL_WINDOW_DAYS.funding,
          subject: industry,
          round,
          category: "news",
        });
      }
    }
    if (trigger === "hiring") {
      const roles = clean(input.hiringRoles);
      const round = roundOf(roles);
      const industry = rotated(industries, round, 1)[0];
      const where = places(Math.floor(round / Math.max(1, industries.length)));
      for (const role of rotated(roles, input.daySlot, SEARCHES_PER_DAY[trigger])) {
        searches.push({
          trigger,
          query: `Hiring ${role}${industry ? ` at a ${industry} company` : ""}${where ? ` in ${where}` : ""}`,
          days: SIGNAL_WINDOW_DAYS.hiring,
          subject: role,
          round,
          includeDomains: JOB_BOARD_DOMAINS,
        });
      }
    }
    if (trigger === "new_job") {
      for (const title of rotated(clean(input.titles), input.daySlot, SEARCHES_PER_DAY[trigger])) {
        searches.push({
          trigger,
          query: `I'm happy to share that I'm starting a new position as ${title}`,
          days: SIGNAL_WINDOW_DAYS.new_job,
          subject: title,
          round: 0,
          includeDomains: LINKEDIN_POSTS,
        });
      }
    }
    if (trigger === "topic_post") {
      for (const keyword of rotated(clean(input.keywords), input.daySlot, SEARCHES_PER_DAY[trigger])) {
        searches.push({
          trigger,
          query: keyword,
          days: SIGNAL_WINDOW_DAYS.topic_post,
          subject: keyword,
          round: 0,
          includeDomains: LINKEDIN_POSTS,
          results: POSTS_PER_TOPIC,
        });
      }
    }
  }
  return searches;
}

export type SignalSearchResult = {
  url: string;
  title: string;
  author: string;
  publishedDate: string;
  text: string;
};

const POST_BYLINE = /\*\*([^*\n]+)\*\*(?::[ \t]*([^\n]+))?/;
// "5d Edited", "1 Tag", "3 dni", "1일", "1d •": how LinkedIn dates a post.
const POST_AGE = /^\d{1,2}\s?\p{L}{1,12}\.?(?:\s.{0,20})?$/u;

/** The name part of a LinkedIn post's address, or "" when it is no post. */
export function linkedInPostSlug(value: string) {
  try {
    const url = new URL(value);
    if (!/(?:^|\.)linkedin\.com$/i.test(url.hostname)) return "";
    return decodeURIComponent(url.pathname.match(/^\/posts\/([^/_]+)_/)?.[1] || "");
  } catch {
    return "";
  }
}

/**
 * The author and the post from any of the layouts the search provider returns:
 * its own (`**Name**: headline.`, `---`, the post), the page as LinkedIn shows
 * it (name, age, the post, then the comments), or a title and the post with no
 * author at all. A name is "" and a headline is "" when the layout has none.
 */
export function readLinkedInPost(result: Pick<SignalSearchResult, "author" | "text">) {
  const text = withoutPostComments(result.text);
  const [header = "", ...rest] = text.split(/\n?---\s/);
  const byline = rest.length ? header.match(POST_BYLINE) : null;
  if (byline) {
    return {
      name: byline[1].trim(),
      headline: (byline[2] || "").trim().replace(/\.$/, ""),
      body: linkedInPostBody(text),
    };
  }
  const blocks = text.split(/\n\s*\n/).map((block) => block.trim()).filter(Boolean);
  const name = result.author.trim();
  // Comments follow in the same shape, so only the first block after the
  // author's own name and the age is certain to be theirs.
  const from = name ? blocks.indexOf(name) : -1;
  if (from >= 0) {
    const age = [from + 1, from + 2].find((index) => POST_AGE.test(blocks[index] || ""));
    if (age === undefined) return { name, headline: "", body: "" };
    return {
      name,
      headline: age === from + 2 ? blocks[from + 1] : "",
      body: (blocks[age + 1] || "").replace(/\s+/g, " "),
    };
  }
  // "# Title · 2026-12-21T00:00:00+00:00", then nothing but the post.
  const bare = /^# .* · \d{4}-\d{2}-\d{2}T\S+$/.test(blocks[0] || "");
  return { name, headline: "", body: bare ? blocks.slice(1).join(" ").replace(/\s+/g, " ") : "" };
}

/** A post in the one layout the rest of the code reads. */
export function linkedInPostText(post: { name: string; headline: string; body: string }) {
  const line = (value: string) => value.replace(/[*\s]+/g, " ").trim();
  return `**${line(post.name)}**${post.headline ? `: ${line(post.headline)}` : ""}.\n\n---\n\n${post.body}`;
}

/**
 * The person who wrote a LinkedIn post result. Null for a company page's post
 * and for anything that is not a post, because a message to "the author" of
 * those would go to nobody or to the wrong person.
 *
 * Post results read: `**Name**: headline.` then `---` then the post. A company
 * page's post has the bold name with no headline after it.
 */
export function linkedInPostAuthor(result: Pick<SignalSearchResult, "url" | "author" | "text">) {
  const slug = linkedInPostSlug(result.url);
  if (!slug) return null;
  const header = result.text.split(/\n?---\s/)[0] || "";
  const byline = header.match(/\*\*([^*\n]+)\*\*:\s*([^\n]+)/);
  const headline = (byline?.[2] || "").trim().replace(/\.$/, "");
  const name = (byline?.[1] || "").trim();
  if (!name || !headline) return null;
  return { name, headline, linkedInUrl: `https://www.linkedin.com/in/${slug}/` };
}

/**
 * A LinkedIn post result without the comments and reaction counts the search
 * provider adds under it, so nobody else's words can pass as the author's.
 */
export function withoutPostComments(text: string) {
  const end = text.search(/^## (?:Comments(?: \(.*\))?|Engagement)[ \t]*$/m);
  return end < 0 ? text : text.slice(0, end).trim();
}

/** The post itself, without the title and byline the search result puts in front. */
export function linkedInPostBody(text: string) {
  const parts = text.split(/\n?---\s/);
  return parts.slice(1).join(" ").replace(/\s+/g, " ").trim();
}

function excerpt(text: string, max: number) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), max - 40)).trim()}...`;
}

/** One signal found on the web, about a person or about a company. */
export type IntentSignalEvent = {
  trigger: WebSignalTrigger;
  evidence?: string[];
  /** The fact in one line, as shown on the lead. */
  text: string;
  /** The person's own words, for a signal that is a post. */
  quote: string;
  /** Where the fact was published. */
  url: string;
  observedAt: string;
  person?: SignalPerson;
  company?: { name: string; website: string; description: string };
};

export type SignalPerson = {
  name: string;
  title: string;
  /** How their profile puts the job in `title`, when it already names it. */
  headline?: string;
  linkedInUrl: string;
  company?: string;
  location?: string;
};

/** What the model read out of one search result. Everything else is code. */
export type ExtractedSignal = {
  index: number;
  evidence?: string[];
  company?: string;
  website?: string;
  description?: string;
  amount?: string;
  round?: string;
  role?: string;
};

function observedAt(result: SignalSearchResult) {
  const time = Date.parse(result.publishedDate);
  return Number.isFinite(time) ? new Date(time).toISOString() : "";
}

/**
 * Turns the model's reading of the search results into events, newest first.
 * A result is dropped when the part an event cannot do without is missing:
 * the company for funding and hiring, a named person for posts, and the date
 * for all of them (an undated "raised funding" may be years old).
 */
export function buildSignalEvents(
  search: Pick<SignalSearch, "trigger" | "subject">,
  results: SignalSearchResult[],
  extracted: ExtractedSignal[],
): IntentSignalEvent[] {
  // Search order is relevance, not time. Keep the newest usable source for
  // each company or author, even if a headline ranked ahead of it.
  const events = new Map<string, IntentSignalEvent>();
  const supported = (event: IntentSignalEvent) => Boolean(event.quote || event.evidence?.length);
  function keep(key: string, event: IntentSignalEvent) {
    const previous = events.get(key);
    if (!previous || (supported(event) === supported(previous)
      ? event.observedAt > previous.observedAt
      : supported(event))) {
      events.set(key, event);
    }
  }
  for (const item of extracted) {
    const result = results[item.index];
    if (!result?.url) continue;
    const when = observedAt(result);
    if (!when) continue;
    const company = (item.company || "").trim();
    const role = (item.role || "").trim();
    // Never display or score a model's paraphrase as proof. A post's profile
    // headline is not part of what its author said in the post.
    const fromCompany = search.trigger === "funding" || search.trigger === "hiring";
    const source = fromCompany ? result.text.replace(/\s+/g, " ") : linkedInPostBody(result.text);
    const evidence = [...new Set((item.evidence || [])
      .map((value) => value.replace(/\s+/g, " ").trim())
      .filter((value) => value.length >= 12 && source.includes(value)))].slice(0, 3);

    if (search.trigger === "funding" || search.trigger === "hiring") {
      if (!company) continue;
      if (search.trigger === "hiring" && !role) continue;
      const key = companyNameKey(company);
      if (!key) continue;
      const amount = (item.amount || "").trim();
      const round = (item.round || "").trim();
      const raised = amount
        ? `raised ${amount}${round ? ` in a ${round} round` : ""}`
        : round
          ? `raised a ${round} round`
          : "raised new funding";
      keep(key, {
        trigger: search.trigger,
        ...(evidence.length ? { evidence } : {}),
        text: search.trigger === "funding" ? `${company} ${raised}` : `${company} is hiring: ${role}`,
        quote: "",
        url: result.url,
        observedAt: when,
        company: {
          name: company,
          website: (item.website || "").trim(),
          description: (item.description || "").trim(),
        },
      });
      continue;
    }

    const author = linkedInPostAuthor(result);
    if (!author || !source) continue;
    const newRole = search.trigger === "new_job" ? role : "";
    // A post often shortens the role ("Director") that the headline spells out.
    // A headline that names neither the company nor the role is the old job, and
    // so is one with the role at another company.
    const names = (name: string) =>
      Boolean(companyNameKey(name)) && companyNameKey(author.headline).includes(companyNameKey(name));
    const hasNewJob = names(company) || (names(newRole) && !/\bat\b|@/i.test(author.headline));
    keep(author.linkedInUrl, {
      trigger: search.trigger,
      ...(evidence.length ? { evidence } : {}),
      text:
        search.trigger === "new_job"
          ? `Started a new role${role ? `: ${role}` : ""}${company ? ` at ${company}` : ""}`
          : `Posted about ${search.subject}`,
      quote: excerpt(source, 280),
      url: result.url,
      observedAt: when,
      person: {
        name: author.name,
        // Someone who just changed jobs often still has the old one as headline.
        title: newRole || author.headline,
        ...(newRole && hasNewJob ? { headline: author.headline } : {}),
        linkedInUrl: author.linkedInUrl,
        ...(search.trigger === "new_job" && company ? { company } : {}),
      },
    });
  }
  return [...events.values()].sort((left, right) => right.observedAt.localeCompare(left.observedAt));
}

/**
 * The companies to follow up today out of one search's events. Each one costs
 * two more web searches, so a day takes COMPANIES_PER_SEARCH of them and the
 * next time the search is asked (its round) takes the next ones. The same day
 * always picks the same companies, so repeat runs that day reuse the stored
 * answers and cost nothing.
 */
export function companyEventsForDay(events: IntentSignalEvent[], round: number) {
  return rotated(
    events.filter((event) => event.company),
    round * COMPANIES_PER_SEARCH,
    COMPANIES_PER_SEARCH,
  );
}

const LEGAL_FORM = /^(?:inc|llc|ltd|limited|gmbh|corp|corporation|co)$/;

// A name as it grows word by word, without accents, brackets, legal form and a
// leading "The": "The Acme Robotics Inc." is ["acme", "acmerobotics"].
function growingNames(name: string) {
  const words = name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\(.*?\)/g, " ")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word && !LEGAL_FORM.test(word));
  if (words.length > 1 && words[0] === "the") words.shift();
  return words.map((_, index) => words.slice(0, index + 1).join(""));
}

/** A company name reduced to what two spellings of it share. */
export function companyNameKey(name: string) {
  return growingNames(name).at(-1) || "";
}

/**
 * Whether two names could be one company ("Perk" and "Perk (formerly
 * TravelPerk)", "Acme" and "Acme Robotics", never "Meta" and "Metabase"). Only
 * a first filter: different companies share names, so the caller still has to
 * prove which one it is.
 */
export function couldBeSameCompany(a: string, b: string) {
  const [left, right] = [growingNames(a), growingNames(b)];
  if (!left.length || !right.length) return false;
  return left.includes(right.at(-1)!) || right.includes(left.at(-1)!);
}

/** `linkedin.com/in/<slug>` in the one form leads are stored in, or "". */
export function linkedInProfileUrl(value: string) {
  try {
    const url = new URL(value);
    if (!/(?:^|\.)linkedin\.com$/i.test(url.hostname)) return "";
    const slug = url.pathname.match(/^\/in\/([^/]+)/)?.[1];
    return slug ? `https://www.linkedin.com/in/${slug}/` : "";
  } catch {
    return "";
  }
}

/**
 * Which saved-lead signal types count as which signal, for the Leads filter.
 * Comments and likes are one choice: both mean "engaged with a post".
 */
export const LEAD_SIGNAL_FILTERS = [
  { id: "funding", label: "Raised funding", types: ["funding"] },
  { id: "hiring", label: "Hiring", types: ["hiring"] },
  { id: "new_job", label: "New job", types: ["new_job"] },
  { id: "topic_post", label: "Posted about a topic", types: ["topic_post"] },
  { id: "engagement", label: "Engaged with a post", types: ["post_comment", "post_reaction"] },
] as const;
export type LeadSignalFilter = (typeof LEAD_SIGNAL_FILTERS)[number]["id"];

export function leadSignalFilter(value: unknown): LeadSignalFilter | "" {
  return LEAD_SIGNAL_FILTERS.find((filter) => filter.id === value)?.id || "";
}

/** One rule for the Leads screen, REST and MCP: does this lead carry the chosen signal? */
export function leadHasSignal(signalType: string | undefined, filter: LeadSignalFilter | "") {
  if (!filter) return true;
  const types: readonly string[] = LEAD_SIGNAL_FILTERS.find((item) => item.id === filter)?.types || [];
  return types.includes(signalType || "");
}

/** Short name of the signal a saved lead carries, or "" for a plain search hit. */
export function leadSignalLabel(signalType: string | undefined) {
  return LEAD_SIGNAL_FILTERS.find((filter) => (filter.types as readonly string[]).includes(signalType || ""))?.label || "";
}

/**
 * The day a signal happened. A source that gives a day without a time is stored
 * as midnight UTC, which in the workspace's zone is the day before anywhere in
 * the Americas.
 */
export function signalDay(observedAt: string | undefined, timeZone: string) {
  const dayOnly = Date.parse(observedAt || "") % 86_400_000 === 0;
  return formatZonedDate(observedAt, dayOnly ? "UTC" : timeZone, { month: "short", day: "numeric" });
}

const SIGNAL_FOR_DRAFTING: Record<WebSignalTrigger, string> = {
  funding: "their company raised funding",
  hiring: "their company is hiring",
  new_job: "they started a new role",
  topic_post: "they wrote a LinkedIn post on a topic the sender works on",
};

/**
 * How long ago a signal happened, for the message writer. The first message
 * goes out after the invite is accepted, which can be weeks after the signal
 * was found, so the age is worked out when the message is written.
 */
export function signalAge(observedAt: string | undefined, now: number) {
  const at = observedAt ? Date.parse(observedAt) : NaN;
  if (!Number.isFinite(at)) return "";
  // Rounded, so a post from 43 hours ago is "2 days ago", not "yesterday".
  const days = Math.max(0, Math.round((now - at) / 86_400_000));
  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 14) return `${days} days ago`;
  if (days < 60) return `about ${Math.round(days / 7)} weeks ago`;
  return `about ${Math.round(days / 30)} months ago`;
}

/**
 * The intent signal as the message writer sees it: what happened, when, and
 * the person's own words when the signal was their post. Empty for leads that
 * were not found by a web signal.
 */
export function intentSignalForDrafting(
  lead: {
    signalType?: string | null;
    signalText?: string | null;
    leadReason?: string | null;
    signalObservedAt?: string | null;
    intent?: { evidence: string };
  },
  now: number,
) {
  if (!isWebSignalTrigger(lead.signalType)) return "";
  const happened = (lead.leadReason || lead.signalText || "").trim();
  if (!happened) return "";
  const words = (lead.intent?.evidence || lead.signalText || "").trim();
  const company = lead.signalType === "hiring" || lead.signalType === "funding";
  const age = signalAge(lead.signalObservedAt || undefined, now);
  return [
    `Reason to write now: ${SIGNAL_FOR_DRAFTING[lead.signalType]}.`,
    `What happened: ${happened}`,
    age ? `When: ${age}` : "",
    company ? "Do not imply this person said it or is shopping for a solution." : "",
    words && words !== happened ? `${company ? "Company source excerpt" : "Their own words in that post"}: ${words}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}
