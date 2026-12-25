// People and company search from LinkedIn's own search pages.
//
// The Voyager GraphQL search query this client used to call now answers
// 200 with an empty result set for every query (verified live), while the
// search pages at linkedin.com/search/results still return full results
// as server-rendered HTML to a signed-in session. So search reads those
// pages with the account's session and parses the result list. The
// markup is LinkedIn's current SDUI output: hashed class names, but
// stable profile/company links and plain result text, which is what the
// parsers below key on.
//
// People results carry a public identifier (vanity), not a member id.
// Callers resolve vanity -> member id with one profile read before any
// outreach. Company results are resolved to numeric ids through the
// company endpoint, because company filters elsewhere need the number.

import { decodeHtml, textContent } from "./login";
import { endpoints } from "./endpoints";
import { mapCompanyResponse } from "./mappers";
import { fetchLinkedInWebPage, voyagerRequest, type OwnSession, type SessionHooks } from "./transport";
import { activityTimestamp, type VoyagerResponse } from "./voyager";

const PAGE_SIZE = 10;
// LinkedIn shows a hundred pages for any search.
const LAST_PAGE = 100;
// What a card prints besides a name, a headline and a place: buttons, counters
// and social proof. Matched as whole lines, because "Connecticut" is a place
// and "Northgate Financial Services" is a company.
const CARD_EXTRA = /^(?:follow(?:ing)?|message|connect|pending|visit my .*|view my .*|people also .*|similar profiles.*|(?:current|past|summary|skills|services|provides services)\s*[:-].*|.*\bmutual connections?\b.*|[\d.,]+\s*[km]?\+? followers?\b.*)$/i;

function rehydrationText(html: string) {
  const script = html.match(/<script[^>]*id=["']rehydrate-data["'][^>]*>([\s\S]*?)<\/script>/i)?.[1] || "";
  const arrayLiteral = script.match(/window\.__como_rehydration__\s*=\s*(\[[\s\S]*\])\s*;?\s*$/)?.[1];
  if (arrayLiteral) {
    try {
      const chunks = JSON.parse(arrayLiteral) as unknown[];
      return chunks.filter((chunk): chunk is string => typeof chunk === "string").join("\n");
    } catch {
      return "";
    }
  }
  // Since December 2026 the page starts with an empty list and pushes each
  // chunk from its own script, as a single-quoted string. A chunk can end in
  // the middle of a word, so they are joined with nothing between them.
  return [...html.matchAll(/window\.__como_rehydration__\.push\('((?:[^'\\]|\\[\s\S])*)'\)/g)]
    .map((match) =>
      match[1].replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[\s\S])/g, (_, escape: string) =>
        escape === "n"
          ? "\n"
          : /^[xu][0-9a-fA-F]+$/.test(escape)
            ? String.fromCharCode(parseInt(escape.slice(1), 16))
            : escape,
      ),
    )
    .join("");
}

function flightMemberIdBySlug(flight: string) {
  const bySlug = new Map<string, string>();
  for (const match of flight.matchAll(/"profileNavTargets":(\{[^}]+\})/g)) {
    try {
      const parsed = JSON.parse(match[1]) as Record<string, unknown>;
      for (const [memberId, url] of Object.entries(parsed)) {
        if (typeof url !== "string" || !memberId.startsWith("ACo")) continue;
        const slug = url.match(/\/in\/([^/?#]+)/)?.[1];
        if (slug) bySlug.set(slug, memberId);
      }
    } catch {
      // ignore malformed chunk
    }
  }
  return bySlug;
}

function flightAvatarsByLabel(flight: string) {
  const avatars = new Map<string, string>();
  const pattern =
    /"aria-labelledby":"([^"]+)"[^{}]*"renderPayload":\{"rootUrl":"(https:\/\/media\.licdn\.com\/[^"]+)","imageRenditions":\[([^\]]+)\]/g;
  for (const match of flight.matchAll(pattern)) {
    const renditions = [...match[3].matchAll(/\{"width":(\d+),"height":\d+,"suffixUrl":"([^"]+)"\}/g)]
      .map((item) => ({ width: Number(item[1]), suffixUrl: item[2] }))
      .sort((a, b) => b.width - a.width);
    if (match[1] && match[2] && renditions[0]?.suffixUrl) {
      avatars.set(match[1], `${match[2]}${renditions[0].suffixUrl}`);
    }
  }
  return avatars;
}

function flightCompanyIdBySlug(flight: string) {
  const bySlug = new Map<string, string>();
  const pattern = /"companyId":"(\d+)"[\s\S]{0,900}?"url":"https:\/\/www\.linkedin\.com\/company\/([^/?#"\\]+)/g;
  for (const match of flight.matchAll(pattern)) {
    if (!bySlug.has(match[2])) bySlug.set(match[2], match[1]);
  }
  return bySlug;
}

function segments(html: string) {
  return decodeHtml(
    html
      .replace(/<script\b[\s\S]*?<\/script\b[^>]*>/gi, " ")
      .replace(/<style\b[\s\S]*?<\/style\s*>/gi, " ")
      .replace(/<[^>]+>/g, "\n"),
  ).replace(/\\u2022/g, "•")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function pictureIn(html: string) {
  const match = html.match(/<img[^>]+(?:src|data-delayed-url)="(https:\/\/[^"]*licdn[^"]*)"/);
  return match?.[1];
}

function resultChunks(html: string, kind: "in" | "company") {
  const region = html.indexOf("data-sdui-screen");
  if (region < 0) return [];
  const body = html.slice(region);
  const linkPattern = new RegExp(String.raw`<a\b[^>]*href="https://www\.linkedin\.com/${kind}/([^"/?#]+)/?"`, "i");
  const listItems = body.split(/role=["']listitem["']/i).slice(1);
  if (listItems.length) {
    const bySlug = new Map<string, { slug: string; html: string }>();
    for (const rawItem of listItems) {
      const openEnd = rawItem.indexOf(">");
      // The cut leaves the start of the next card's tag behind, which read as a
      // line of text and then as the person's place.
      const chunk = rawItem.slice(openEnd >= 0 ? openEnd + 1 : 0, 16_000).replace(/<[^<>]*$/, "");
      // Only take the card's primary entity link (before any social-proof
      // snippet like "Sam Dow & Adam Helmey are mutual connections").
      const headerSlice = chunk.split(/SearchResultssnippet_|are mutual connections|is a mutual connection/i)[0] || chunk;
      const slug = headerSlice.match(linkPattern)?.[1];
      if (!slug || bySlug.has(slug)) continue;
      bySlug.set(slug, { slug, html: chunk });
    }
    if (bySlug.size) return [...bySlug.values()];
  }

  const pattern = new RegExp(String.raw`<a\b[^>]*href="https://www\.linkedin\.com/${kind}/([^"/]+)/?"`, "g");
  // Fallback for synthetic fixtures without role="listitem".
  const bySlug = new Map<string, { slug: string; html: string }>();
  const matches = [...body.matchAll(pattern)];
  for (let index = 0; index < matches.length; index += 1) {
    const slug = matches[index][1];
    const start = matches[index].index || 0;
    const end = matches[index + 1]?.index ?? Math.min(body.length, start + 12_000);
    const chunk = body.slice(start, Math.min(end, start + 12_000));
    const existing = bySlug.get(slug);
    if (!existing || chunk.length > existing.html.length) bySlug.set(slug, { slug, html: chunk });
  }
  return [...bySlug.values()];
}

// Degree lines look like "• 2nd"; the bullet arrives as a real bullet, a
// literal \u2022 escape, or another separator depending on the payload.
const DEGREE = /^(?:[^A-Za-z0-9\s]+\s*)?(1st|2nd|3rd\+?)$/;
// The same label behind a bullet, also in the member's own language ("• 2e",
// "• 3º e +"). Taken for the headline, it failed every job title check.
const BULLET_DEGREE = /\s*•\s*(?:(1st|2nd|3rd)\b.*|\D{0,4}([123])(?!x)\D{0,9})$/i;
// What follows the degree when a post's author has no headline: the post's age
// ("1w •") or the Follow button.
const NOT_A_HEADLINE = /^(?:follow|now|\d+\s*(?:mo|[smhdwy]))\s*(?:•.*)?$/i;

// Past a free account's monthly people-search allowance, LinkedIn still
// answers every search, with about three results and an upgrade notice.
// Both have to hold: the notice text alone could sit in a page bundle.
const MONTHLY_SEARCH_LIMIT = /monthly limit/i;
const LIMITED_RESULT_COUNT = 3;

export function hasMonthlySearchLimit(html: string, resultCount: number) {
  return resultCount <= LIMITED_RESULT_COUNT && MONTHLY_SEARCH_LIMIT.test(`${textContent(html)}\n${rehydrationText(html)}`);
}

// After heavy search traffic LinkedIn pauses search on the account. The page
// still answers 200, with no results and this notice, which read as "nobody
// matches" and kept the searches coming. Do not match its "Try again later":
// ordinary pages carry that in their error texts.
const SEARCH_PAUSED = /unusual search traffic|search activity on your account has been paused/i;

export function hasSearchPause(html: string, resultCount: number) {
  return resultCount === 0 && SEARCH_PAUSED.test(textContent(html));
}

// Every result card on the page, including the ones the parsers skip: a member
// LinkedIn hides from this account has a card but no profile link.
function resultCardCount(html: string) {
  const region = html.indexOf("data-sdui-screen");
  return region < 0 ? 0 : html.slice(region).split(/role=["']listitem["']/i).length - 1;
}

export function parsePeopleResults(html: string) {
  const flight = rehydrationText(html);
  const memberBySlug = flightMemberIdBySlug(flight);
  const avatarsByLabel = flightAvatarsByLabel(flight);
  return resultChunks(html, "in").flatMap(({ slug, html: chunk }) => {
    // Many cards have no place. Read on into the snippet below, "Current: Head of
    // Sales at Acme" became the place and the person was dropped as out of region.
    const lines = segments(chunk.split("SearchResultssnippet_")[0].replace(/<[^<>]*$/, ""));
    const name = (lines[0] || "").replace(BULLET_DEGREE, "").trim();
    if (!name || CARD_EXTRA.test(name) || name.toLowerCase() === "linkedin member") return [];
    // The label stands alone or behind the name, which the card may print twice.
    const degreeIndex = lines.findIndex(
      (line, index) => DEGREE.test(line) || (BULLET_DEGREE.test(line) && (index < 2 || line.startsWith(name) || line.startsWith("•"))),
    );
    const degreeLabel = lines[degreeIndex]?.match(DEGREE) || lines[degreeIndex]?.match(BULLET_DEGREE);
    const degree = (degreeLabel?.[1] || degreeLabel?.[2] || "").replace(/[^123]/g, "");
    const headlineIndex = degreeIndex >= 0 ? degreeIndex + 1 : lines[1] === name ? 2 : 1;
    const headline = lines[headlineIndex];
    const location = lines[headlineIndex + 1];
    const memberId =
      memberBySlug.get(slug) ||
      chunk.match(/SearchResults(ACo[A-Za-z0-9_-]+)/)?.[1] ||
      (slug.startsWith("ACo") ? slug : undefined);
    const labelId = chunk.match(/aria-labelledby="([^"]+)"/)?.[1];
    const picture = pictureIn(chunk) || (labelId ? avatarsByLabel.get(labelId) : undefined);
    const publicIdentifier = slug.startsWith("ACo") ? undefined : slug;
    return [{
      id: memberId || slug,
      ...(memberId ? { provider_id: memberId } : {}),
      ...(publicIdentifier ? { public_identifier: publicIdentifier } : {}),
      profile_url: `https://www.linkedin.com/in/${slug}/`,
      name,
      ...(headline ? { headline } : {}),
      ...(location && !CARD_EXTRA.test(location) && location.length <= 90 ? { location } : {}),
      ...(picture ? { profile_picture_url: picture } : {}),
      ...(degree ? { network_distance: `DISTANCE_${degree}` } : {}),
    }];
  });
}

export function parseCompanyResults(html: string) {
  const flight = rehydrationText(html);
  const companyIdBySlug = flightCompanyIdBySlug(flight);
  return resultChunks(html, "company").flatMap(({ slug, html: chunk }) => {
    const lines = segments(chunk);
    const name = lines[0];
    if (!name || CARD_EXTRA.test(name)) return [];
    const detail = lines[lines[1] === name ? 2 : 1];
    const location = lines[(lines[1] === name ? 2 : 1) + 1];
    const numericId = companyIdBySlug.get(slug);
    return [{
      id: numericId || slug,
      public_identifier: slug,
      profile_url: `https://www.linkedin.com/company/${slug}/`,
      name,
      ...(detail ? { industry: detail } : {}),
      ...(location && !CARD_EXTRA.test(location) && location.length <= 90 ? { location } : {}),
      ...(pictureIn(chunk) ? { profile_picture_url: pictureIn(chunk) } : {}),
    }];
  });
}

// Post results: the page's embedded state pairs each activity id with
// its post URL in card order, and each rendered card starts with a
// "Feed post" label followed by author, headline, age and the post text.
// Zip the two by position.
export function parsePostResults(html: string) {
  const region = html.indexOf("data-sdui-screen");
  if (region < 0) return [];
  const flight = rehydrationText(html);
  // Post results: check Flight rehydration mapping first (current SDUI pages),
  // then fall back to inline activityId + postSlugUrl pairs.
  const activityByKey = new Map<string, string>();
  const shareUrnByActivity = new Map<string, string>();
  for (const match of flight.matchAll(/"activityId":"(\d+)"\}\}\},"rootUrn":"(urn:li:(?:ugcPost|share):\d+)"/g)) {
    shareUrnByActivity.set(match[1], match[2]);
  }
  // Some cards are keyed by their share, not their activity. The activity id
  // callers hold is on the record that carries the post's public address,
  // which ends in the share id.
  const activityByShare = new Map<string, string>();
  for (const match of flight.matchAll(/"activityId":"(\d+)"\}\}\}[^{}]{0,120}"postSlugUrl":"[^"]*-(ugcPost|share)-(\d+)-/g)) {
    activityByShare.set(`urn:li:${match[2]}:${match[3]}`, match[1]);
  }
  for (const match of flight.matchAll(/commentsSectionAnchor-(urn:li:(?:activity|ugcPost|share):(\d+))"\}\],"collectionId":"[^"]*?-commentList([A-Za-z0-9_-]+)FeedType_/g)) {
    const activityId = match[1].includes(":activity:") ? match[2] : activityByShare.get(match[1]);
    if (!activityId) continue;
    activityByKey.set(match[3], activityId);
    if (!match[1].includes(":activity:") && !shareUrnByActivity.has(activityId)) {
      shareUrnByActivity.set(activityId, match[1]);
    }
  }
  if (activityByKey.size) {
    const results: Array<Record<string, unknown>> = [];
    const seenItems = new Set<string>();
    for (const chunk of html.slice(region).split(/role=["']listitem["']/i).slice(1)) {
      const key = chunk.match(/update-card-focus([A-Za-z0-9_-]+)FeedType_/)?.[1];
      const activityId = (key ? activityByKey.get(key) : undefined) || chunk.match(/urn:li:activity:(\d+)/)?.[1];
      if (!activityId || seenItems.has(activityId)) continue;
      seenItems.add(activityId);
      const authorUrl = chunk.match(/href=["'](https:\/\/www\.linkedin\.com\/(?:in|company)\/[^"'?#]+)\/?["']/i)?.[1];
      const isCompany = Boolean(authorUrl?.includes("/company/"));
      const rawLabel = decodeHtml(chunk.match(/aria-label=["']([^"']+)["']/i)?.[1] || "").trim();
      const lines = segments(chunk);
      const author = rawLabel.replace(/\s*(?:Verified Profile|Premium Profile)?\s*(?:1st|2nd|3rd\+?)?$/i, "").trim() || lines[1];
      const degreeIndex = lines.findIndex((line) => DEGREE.test(line));
      const headline = degreeIndex >= 0 ? lines[degreeIndex + 1] : undefined;
      const textBoxStart = chunk.search(/data-testid=["']expandable-text-box["']/i);
      let bodyText = "";
      if (textBoxStart >= 0) {
        const slice = chunk.slice(textBoxStart, textBoxStart + 8_000);
        const openEnd = slice.indexOf(">");
        const closeSpan = slice.indexOf("</span>");
        if (openEnd >= 0) {
          bodyText = textContent(slice.slice(openEnd + 1, closeSpan > openEnd ? closeSpan : openEnd + 4_000));
        }
      }
      const shareUrn = shareUrnByActivity.get(activityId);
      results.push({
        id: activityId,
        social_id: `urn:li:activity:${activityId}`,
        share_url: `https://www.linkedin.com/feed/update/urn:li:activity:${activityId}/`,
        ...(bodyText ? { text: bodyText } : {}),
        ...(activityTimestamp(activityId) ? { parsed_datetime: activityTimestamp(activityId) } : {}),
        author: {
          ...(author ? { name: author } : {}),
          ...(headline && !NOT_A_HEADLINE.test(headline) ? { headline } : {}),
          ...(degreeIndex >= 0 ? { network_distance: `DISTANCE_${lines[degreeIndex].replace(/[^123]/g, "")}` } : {}),
          ...(authorUrl ? { profile_url: authorUrl } : {}),
          ...(isCompany ? { is_company: true } : {}),
        },
        ...(shareUrn ? { thread_urn: shareUrn } : {}),
      });
    }
    if (results.length) return results;
  }
  const pairs: Array<{ activityId: string; url: string }> = [];
  const seen = new Set<string>();
  for (const match of html.matchAll(/\\"activityId\\":\\"(\d+)\\"[\s\S]{0,400}?\\"postSlugUrl\\":\\"([^\\"]+)\\"/g)) {
    if (seen.has(match[1])) continue;
    seen.add(match[1]);
    pairs.push({ activityId: match[1], url: match[2].replace(/\\u002F/g, "/") });
  }
  const cards = html.slice(region).split("Feed post").slice(1).map((chunk) => segments(chunk));
  return pairs.flatMap((pair, index) => {
    const lines = cards[index] || [];
    const author = lines[0];
    const degreeIndex = lines.findIndex((line) => DEGREE.test(line));
    const headline = degreeIndex >= 0 ? lines[degreeIndex + 1] : undefined;
    const textLines = lines.slice((degreeIndex >= 0 ? degreeIndex + 2 : 1)).filter((line) => line !== "Follow" && !/^(?:now|\d+[smhdwy])$/i.test(line));
    const shareUrn = shareUrnByActivity.get(pair.activityId);
    return [{
      id: pair.activityId,
      social_id: `urn:li:activity:${pair.activityId}`,
      share_url: pair.url,
      ...(textLines.length ? { text: textLines.join(" ").slice(0, 1_000) } : {}),
      ...(activityTimestamp(pair.activityId) ? { parsed_datetime: activityTimestamp(pair.activityId) } : {}),
      author: { ...(author ? { name: author } : {}), ...(headline ? { headline } : {}) },
      ...(shareUrn ? { thread_urn: shareUrn } : {}),
    }];
  });
}

// ------------------------------------------------------------ URL search

export type ParsedLinkedInUrl =
  // pageUrl is the copied classic search page itself. Paging that exact URL keeps
  // every filter the person set (title, industry, network, school...), where
  // rebuilding it from keywords + filters kept only location and company.
  | { kind: "search"; resultType: "PEOPLE" | "COMPANIES" | "CONTENT"; keywords: string; filters: Array<{ key: string; values: string[] }>; pageUrl?: string }
  | { kind: "profile"; identifier: string }
  | { kind: "company"; identifier: string };

function jsonListParam(url: URL, name: string) {
  const raw = url.searchParams.get(name);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
  } catch {
    return [raw];
  }
}

// Accepts the URLs a person copies out of LinkedIn: search result pages
// (keywords and facet filters ride in the query string), Sales Navigator
// people searches (keywords plain or inside the rison `query` parameter),
// and single profile or company pages. Anything else returns null so the
// caller can refuse it plainly instead of guessing.
export function parseLinkedInSearchUrl(raw: string): ParsedLinkedInUrl | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !(url.hostname === "linkedin.com" || url.hostname.endsWith(".linkedin.com"))) return null;
  const path = url.pathname.replace(/\/+$/, "");

  const profile = path.match(/^\/in\/([^/]+)$/);
  if (profile) return { kind: "profile", identifier: decodeURIComponent(profile[1]) };
  const company = path.match(/^\/company\/([^/]+)$/);
  if (company) return { kind: "company", identifier: decodeURIComponent(company[1]) };

  const classic = path.match(/^\/search\/results\/(people|companies|content|all)$/);
  if (classic) {
    const resultType = classic[1] === "companies" ? "COMPANIES" : classic[1] === "content" ? "CONTENT" : "PEOPLE";
    const geo = jsonListParam(url, "geoUrn");
    const filters =
      resultType === "PEOPLE"
        ? [
            { key: "geoUrn", values: geo },
            { key: "currentCompany", values: jsonListParam(url, "currentCompany") },
          ]
        : resultType === "COMPANIES"
          ? [{ key: "companyHqGeo", values: geo }]
          : [];
    const pageUrl = new URL(url.toString());
    // Pages are only read from www. The All tab previews about three people
    // among posts and companies; the People tab lists all of them.
    pageUrl.hostname = "www.linkedin.com";
    if (classic[1] === "all") pageUrl.pathname = "/search/results/people/";
    pageUrl.hash = "";
    pageUrl.searchParams.delete("page");
    return { kind: "search", resultType, keywords: url.searchParams.get("keywords") || "", filters, pageUrl: pageUrl.toString() };
  }

  if (/^\/sales\/search\/people/.test(path) || /^\/sales\/lists\/people/.test(path)) {
    let keywords = url.searchParams.get("keywords") || "";
    if (!keywords) {
      // Older Sales Navigator links carry the query rison-encoded.
      keywords = url.searchParams.get("query")?.match(/keywords:([^,)]+)/)?.[1] || "";
      try {
        keywords = decodeURIComponent(keywords).replace(/^"|"$/g, "");
      } catch {
        // keep the raw token
      }
    }
    // A Sales Navigator link with no readable keywords carries filters
    // this client does not parse; refuse it instead of running an
    // unscoped people search that would return the wrong leads.
    if (!keywords.trim()) return null;
    return { kind: "search", resultType: "PEOPLE", keywords, filters: [] };
  }

  return null;
}

function searchUrl(input: { resultType: "PEOPLE" | "COMPANIES" | "CONTENT"; keywords: string; filters: Array<{ key: string; values: string[] }>; page: number; pageUrl?: string }) {
  if (input.pageUrl) {
    const copied = new URL(input.pageUrl);
    copied.searchParams.set("page", String(input.page));
    return copied;
  }
  const path = input.resultType === "PEOPLE" ? "people" : input.resultType === "COMPANIES" ? "companies" : "content";
  const url = new URL(`https://www.linkedin.com/search/results/${path}/`);
  if (input.keywords.trim()) url.searchParams.set("keywords", input.keywords.trim());
  url.searchParams.set("origin", "FACETED_SEARCH");
  url.searchParams.set("page", String(input.page));
  for (const filter of input.filters) {
    if (!filter.values.length) continue;
    // Web search takes the same filter values as the GraphQL query, JSON
    // encoded. companyHqGeo is the GraphQL name; the page calls it geoUrn.
    const key = filter.key === "companyHqGeo" ? "geoUrn" : filter.key;
    url.searchParams.set(key, JSON.stringify(filter.values));
  }
  return url;
}

export async function webSearch(
  session: OwnSession,
  input: {
    resultType: "PEOPLE" | "COMPANIES" | "CONTENT";
    keywords: string;
    filters: Array<{ key: string; values: string[] }>;
    start: number;
    limit: number;
    pageUrl?: string;
  },
  hooks: SessionHooks = {},
) {
  const items: Array<Record<string, unknown>> = [];
  const seenIds = new Set<string>();
  let page = Math.floor(input.start / PAGE_SIZE) + 1;
  let more = false;
  let limitReached = false;
  let paused = false;
  let failed = false;
  let empty = false;
  let hiddenPages = 0;
  let pagesFetched = 0;
  while (items.length < input.limit && pagesFetched < 5) {
    pagesFetched += 1;
    let html: string;
    try {
      html = await fetchLinkedInWebPage(session, searchUrl({ ...input, page }), hooks);
    } catch (error) {
      // The people on the pages before this one are still good. If the account
      // has a problem, the next search meets it on its first page.
      if (!items.length) throw error;
      more = false;
      failed = true;
      break;
    }
    const parsed = input.resultType === "PEOPLE" ? parsePeopleResults(html) : input.resultType === "COMPANIES" ? parseCompanyResults(html) : parsePostResults(html);
    if (input.resultType === "PEOPLE" && pagesFetched === 1 && hasMonthlySearchLimit(html, parsed.length)) limitReached = true;
    if (hasSearchPause(html, parsed.length)) {
      paused = true;
      more = false;
      break;
    }
    let added = 0;
    for (const item of parsed) {
      const id = String(item.id || "");
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      items.push(item);
      added += 1;
    }
    // A page is the last one when it is short on cards, not when it is short on
    // people we could read. Counting only readable people ended a search at the
    // first page that held two hidden members or two people already seen.
    const cards = Math.max(resultCardCount(html), parsed.length);
    // The people LinkedIn hides from this account come last, so two pages of
    // nobody else are followed by more of the same.
    hiddenPages = parsed.length ? 0 : hiddenPages + 1;
    more =
      page < LAST_PAGE &&
      (input.resultType === "CONTENT" ? added > 0 : cards >= PAGE_SIZE - 1 && (added > 0 || !parsed.length) && hiddenPages < 2);
    // Full pages and then one without a single card.
    empty = input.resultType !== "CONTENT" && page > 1 && !cards;
    if (!more) break;
    page += 1;
  }
  const sliced = items.slice(0, input.limit);
  if (input.resultType === "COMPANIES") {
    // Company filters and employee search need the numeric company id.
    // Resolve only slugs that did not already carry a numeric companyId in the page payload.
    for (const item of sliced) {
      if (/^\d+$/.test(String(item.id || ""))) continue;
      try {
        const company = mapCompanyResponse((await voyagerRequest(session, { path: endpoints.companyByUniversalName(String(item.public_identifier)) }, hooks)) as VoyagerResponse);
        if (company?.id) item.id = company.id;
      } catch {
        // The slug still opens the company; a later read can resolve it.
      }
    }
  }
  // Pages, not people: short pages would otherwise be read a second time.
  const next = items.length > input.limit ? input.start + input.limit : (page - 1) * PAGE_SIZE;
  return { items: sliced, more, next, limitReached, paused, failed, empty };
}
