import "server-only";

import {
  buildSignalEvents,
  companyNameKey,
  linkedInPostSlug,
  linkedInPostText,
  linkedInProfileUrl,
  readLinkedInPost,
  titlesForDay,
  type IntentSignalEvent,
  type SignalPerson,
  type SignalSearch,
  type SignalSearchResult,
} from "@/lib/intent-signals";
import { websiteHost } from "@/lib/competitor-pages";
import { isRecentEnough } from "@/lib/competitor-engagement";
import { pickSignalCompany, readIntentSignals } from "./ai";
import { readSignalCache, writeSignalCache } from "./data";

/**
 * Finds intent signals on the open web. Nothing here touches a LinkedIn
 * account: the searches run through the web search provider, so a signals
 * agent spends none of the user's LinkedIn search allowance.
 *
 * Every answer is stored and shared (readSignalCache). A day's question is
 * paid for once, however many agents and repeat runs ask it.
 */

const EXA_URL = "https://api.exa.ai";
const DAY_MS = 86_400_000;
// One answer per question per day. Kept a little longer than the day it
// belongs to, so a run just after midnight never reads a half-written day.
const SEARCH_TTL_MS = 2 * DAY_MS;
// Which company an article is about does not change.
const COMPANY_TTL_MS = 30 * DAY_MS;
// Who works there changes slowly, and a signal is only followed for two weeks.
const PEOPLE_TTL_MS = 14 * DAY_MS;

type ExaWorkRole = {
  title?: string | null;
  location?: string | null;
  dates?: { to?: string | null } | null;
  company?: { id?: string | null; name?: string | null } | null;
};

type ExaResult = {
  url?: string | null;
  title?: string | null;
  author?: string | null;
  publishedDate?: string | null;
  text?: string | null;
  entities?: Array<{
    id?: string | null;
    type?: string | null;
    properties?: {
      name?: string | null;
      description?: string | null;
      location?: string | null;
      workHistory?: ExaWorkRole[] | null;
    } | null;
  }> | null;
};

async function askExa(path: "/search" | "/contents", body: Record<string, unknown>) {
  const apiKey = process.env.EXA_API_KEY?.trim();
  if (!apiKey) throw new Error("EXA_API_KEY is not set, so intent signals cannot be searched.");
  const send = () =>
    fetch(`${EXA_URL}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  let response = await send();
  // The provider limits requests per second, and several agents can run at once.
  if (response.status === 429) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    response = await send();
  }
  if (!response.ok) throw new Error(`Signal search failed with status ${response.status}.`);
  const payload = (await response.json()) as { results?: ExaResult[] };
  if (!Array.isArray(payload?.results)) throw new Error("Signal search returned invalid results.");
  return payload.results;
}

const exaSearch = (body: Record<string, unknown>) => askExa("/search", body);

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

type PostAuthor = { headline: string; title: string; company: string; location: string };

/**
 * What the web index knows about the people behind these posts, by the name in
 * the post's address. A post says neither where its author lives nor, in most
 * layouts, what they do, and asking LinkedIn costs a profile view. Company
 * pages have no such profile, which is how they are told apart.
 */
async function readPostAuthors(slugs: string[]) {
  const authors = new Map<string, PostAuthor>();
  if (!slugs.length) return authors;
  const results = await askExa("/contents", {
    urls: slugs.map((slug) => `https://www.linkedin.com/in/${encodeURIComponent(slug)}/`),
    text: { maxCharacters: 400 },
  });
  for (const result of results) {
    const person = (result.entities || []).find((item) => item?.type === "person")?.properties;
    const slug = profileSlug(text(result.url));
    if (!person || !slug) continue;
    const role = (person.workHistory || []).find((item) => item?.dates?.to == null && text(item?.title));
    const location = text(person.location);
    // "# Name", the headline, the place. Without a headline the place is next.
    const second = text(result.text).split(/\n\s*\n/)[1]?.trim() || "";
    authors.set(slug, {
      headline: location && second.startsWith(location) ? "" : second,
      title: text(role?.title),
      company: text(role?.company?.name),
      location,
    });
  }
  return authors;
}

function profileSlug(url: string) {
  const slug = linkedInProfileUrl(url).match(/\/in\/([^/]+)\/$/)?.[1] || "";
  try {
    return decodeURIComponent(slug).toLowerCase();
  } catch {
    return slug.toLowerCase();
  }
}

/** Posts by people only, each in the one layout buildSignalEvents reads. */
async function readPosts(results: SignalSearchResult[]) {
  const posts = results.flatMap((result) => {
    const slug = linkedInPostSlug(result.url).toLowerCase();
    const post = readLinkedInPost(result);
    return slug && post.body ? [{ result, slug, post }] : [];
  });
  const authors = await readPostAuthors([...new Set(posts.map(({ slug }) => slug))]);
  return {
    authors,
    posts: posts.flatMap(({ result, slug, post }) => {
      const author = authors.get(slug);
      const headline = post.headline || author?.headline || author?.title || "";
      // No headline anywhere: a company page, or nobody we can judge.
      if (!post.name || !headline) return [];
      return [{ ...result, text: linkedInPostText({ ...post, headline }) }];
    }),
  };
}

/** The day's events for one search: funding rounds, job posts or LinkedIn posts. */
export async function findSignalEvents(
  search: SignalSearch,
  industries: string[],
  daySlot: number,
): Promise<IntentSignalEvent[]> {
  // v4 dropped every post that came as a LinkedIn page and knew no locations.
  const key = `search:v5:${JSON.stringify([daySlot, search.trigger, search.query, search.days, industries])}`;
  const cached = await readSignalCache<IntentSignalEvent[]>(key, SEARCH_TTL_MS);
  if (cached) return cached;

  const isPost = search.trigger === "new_job" || search.trigger === "topic_post";
  const found = (
    await exaSearch({
      query: search.query,
      numResults: search.results ?? 10,
      startPublishedDate: new Date(Date.now() - search.days * DAY_MS).toISOString(),
      ...(search.category ? { category: search.category } : {}),
      ...(search.includeDomains ? { includeDomains: search.includeDomains } : {}),
      contents: { text: { maxCharacters: 5000 } },
    })
  )
    .filter((result) => isRecentEnough(text(result.publishedDate), search.days * DAY_MS))
    .map((result) => ({
      url: text(result.url),
      title: text(result.title),
      author: text(result.author),
      publishedDate: text(result.publishedDate),
      text: text(result.text),
    }));
  const { posts: results, authors } = isPost
    ? await readPosts(found)
    : { posts: found, authors: new Map<string, PostAuthor>() };
  const extracted = await readIntentSignals({
    trigger: search.trigger,
    subject: search.subject,
    industries,
    results,
  });
  const events = buildSignalEvents(search, results, extracted).map((event) => {
    const author = event.person && authors.get(profileSlug(event.person.linkedInUrl));
    if (!event.person || !author) return event;
    return {
      ...event,
      person: {
        ...event.person,
        ...(author.location ? { location: author.location } : {}),
        // The headline is often a slogan. Not for a new job: the index still
        // lists the old one, and the post names the new one.
        ...(search.trigger === "topic_post" && author.title
          ? { title: author.title, headline: event.person.title, ...(author.company ? { company: author.company } : {}) }
          : {}),
      },
    };
  });
  await writeSignalCache(key, events, SEARCH_TTL_MS);
  return events;
}

type SignalCompany = { id: string; name: string };

function startsTheSame(a: string, b: string) {
  const [left, right] = [companyNameKey(a), companyNameKey(b)];
  return Boolean(left && right) && (left.startsWith(right) || right.startsWith(left));
}

/**
 * The company record an event is about, or null when it cannot be proven.
 * Names collide, so the name alone never counts: the company's own website
 * proves it, and failing that the model compares what each company does.
 */
async function matchSignalCompany(event: IntentSignalEvent): Promise<SignalCompany | null> {
  const company = event.company;
  const site = websiteHost(company?.website || "");
  // With neither of the two proofs there is nothing to pay a search for.
  if (!company || (!site && !company.description)) return null;
  const key = `company:${event.url}|${companyNameKey(company.name)}`;
  const cached = await readSignalCache<{ match: SignalCompany | null }>(key, COMPANY_TTL_MS);
  if (cached) return cached.match;

  const results = await exaSearch({
    query: `${company.name} ${company.description}`.trim(),
    category: "company",
    numResults: 5,
  });
  const candidates = results.flatMap((result) => {
    const entity = (result.entities || []).find((item) => item?.type === "company");
    const id = text(entity?.id);
    const name = text(entity?.properties?.name) || text(result.title);
    const website = websiteHost(text(result.url));
    // A company that renamed itself still has the website the news names, and
    // "Scale" is listed as "ScaleAI". The model decides about the rest.
    if (!id || !((site && website === site) || startsTheSame(name, company.name))) return [];
    return [{
      id,
      name,
      website,
      description: text(entity?.properties?.description),
    }];
  });

  let match = (site && candidates.find((candidate) => candidate.website === site)) || null;
  if (!match && candidates.length && company.description) {
    const index = await pickSignalCompany({
      name: company.name,
      description: company.description,
      candidates: candidates.map(({ name, website, description }) => ({ name, website, description })),
    });
    match = candidates[index] || null;
  }
  const answer = match ? { id: match.id, name: match.name } : null;
  await writeSignalCache(key, { match: answer }, COMPANY_TTL_MS);
  return answer;
}

/**
 * People who hold one of the wanted titles at the company an event is about,
 * right now. Empty when the company cannot be proven or nobody fits.
 */
export async function findSignalCompanyPeople(
  event: IntentSignalEvent,
  titles: string[],
  daySlot: number,
): Promise<SignalPerson[]> {
  const wanted = titlesForDay(titles, daySlot);
  if (!event.company || !wanted.length) return [];
  const company = await matchSignalCompany(event);
  if (!company) return [];

  const key = `people:${company.id}|${wanted.join("|").toLowerCase()}`;
  const cached = await readSignalCache<SignalPerson[]>(key, PEOPLE_TTL_MS);
  if (cached) return cached;

  const results = await exaSearch({
    // What the company does steers the search to this company and away from
    // others with the same name. The id check below is what decides.
    query: `${wanted.join(", ")} at ${company.name}${event.company.description ? `, ${event.company.description}` : ""}`,
    category: "people",
    numResults: 10,
  });
  const people = results.flatMap((result) => {
    const person = (result.entities || []).find((item) => item?.type === "person")?.properties;
    // A role with no end date at this exact company: a past job there, or a
    // job at a namesake, is not a reason to write about this event.
    const role = (person?.workHistory || []).find(
      (item) => item?.dates?.to == null && text(item?.company?.id) === company.id,
    );
    const linkedInUrl = linkedInProfileUrl(text(result.url));
    const name = text(person?.name) || text(result.author);
    const title = text(role?.title);
    if (!role || !linkedInUrl || !name || !title) return [];
    return [{
      name,
      title,
      linkedInUrl,
      company: text(role.company?.name) || company.name,
      location: text(person?.location) || text(role.location),
    }];
  });
  await writeSignalCache(key, people, PEOPLE_TTL_MS);
  return people;
}
