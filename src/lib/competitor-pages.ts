/**
 * Deciding which LinkedIn page belongs to a competitor.
 *
 * Names and guessed addresses are not enough: linkedin.com/company/skylead is
 * an airline, not the outreach tool. So a page only counts when it states the
 * competitor's own website as its website. That is not enough alone either:
 * anyone can type a website, and linkedin.com/company/social-selling-xperts
 * lists SalesRobot's. The page has to carry the competitor's name as well.
 */

export type CompanyPageResult = {
  url?: string | null;
  title?: string | null;
  text?: string | null;
  image?: string | null;
};

/** One competitor as the setup step lists it. */
export type CompetitorPage = {
  name: string;
  url: string;
  website: string;
  // 0 and "" when the user added the page and we never looked it up.
  followers: number;
  logoUrl: string;
};

// Steal Customers works from people who comment. A page almost nobody follows
// has no comments, and the lookalikes of a brand are nearly always tiny.
export const MIN_COMPETITOR_FOLLOWERS = 300;

export function websiteHost(value: string) {
  try {
    const url = new URL(/^https?:\/\//i.test(value.trim()) ? value.trim() : `https://${value.trim()}`);
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    return host.includes(".") ? host : "";
  } catch {
    return "";
  }
}

function sameSite(a: string, b: string) {
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

function companyPageUrl(value: string) {
  try {
    const url = new URL(value);
    if (!/(?:^|\.)linkedin\.com$/i.test(url.hostname)) return "";
    const slug = url.pathname.match(/^\/company\/([^/]+)/i)?.[1];
    return slug ? `https://www.linkedin.com/company/${slug.toLowerCase()}` : "";
  } catch {
    return "";
  }
}

/** Same company page, however the address was typed or pasted. */
export function sameLinkedInPage(a: string, b: string) {
  const page = (value: string) =>
    companyPageUrl(/^https?:\/\//i.test(value) ? value : `https://${value}`) || value.trim().toLowerCase();
  return page(a) === page(b);
}

// The page text comes in two shapes: LinkedIn's own ("Website https://acme.com",
// "9,469 followers") and a company record ("- Homepage: acme.com",
// "- Linkedin Followers: 172").
function statedWebsite(text: string) {
  return websiteHost(text.match(/^[-\s]*(?:website|homepage):?\s+(\S+)\s*$/im)?.[1] || "");
}

function followerCount(text: string) {
  const match = text.match(/linkedin followers:\s*([\d,]+)/i) || text.match(/([\d,]+)\+? followers/i);
  return Number(match?.[1]?.replace(/,/g, "") || 0);
}

const lettersOnly = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

// 2 = carries the competitor's name, 1 = only its website's name (Extensiv's
// page for a product it bought), 0 = neither.
function nameMatch(name: string, site: string, url: string, title: string) {
  const page = [lettersOnly(title.split(/ \| | - Employees/i)[0]), lettersOnly(url.split("/").pop() || "")];
  const carries = (brand: string) => Boolean(brand) && page.some((label) => label.includes(brand));
  // "HotSchedules (Fourth)" is looked up as "HotSchedules".
  if (carries(lettersOnly(name.replace(/\(.*?\)/g, "")))) return 2;
  return carries(lettersOnly(site.split(".")[0])) ? 1 : 0;
}

// Only LinkedIn's own image host: this address is loaded in the user's browser.
function logoFrom(value: string) {
  return /^https:\/\/media\.licdn\.com\//i.test(value) ? value : "";
}

/** The competitor's LinkedIn page, or null when none can be proven. */
export function verifiedCompetitorPage(
  { name, website }: { name: string; website: string },
  results: CompanyPageResult[],
): CompetitorPage | null {
  const site = websiteHost(website);
  if (!site) return null;
  let best: CompetitorPage | null = null;
  let bestMatch = 0;
  for (const result of results) {
    const url = companyPageUrl(result.url || "");
    const text = result.text || "";
    const stated = statedWebsite(text);
    const followers = followerCount(text);
    if (!url || !stated || !sameSite(stated, site)) continue;
    const match = nameMatch(name, site, url, result.title || "");
    if (!match || followers < MIN_COMPETITOR_FOLLOWERS) continue;
    if (match > bestMatch || (match === bestMatch && followers > (best?.followers ?? 0))) {
      best = { name, url, website: site, followers, logoUrl: logoFrom(result.image || "") };
      bestMatch = match;
    }
  }
  return best;
}

/**
 * A LinkedIn company or person the user added by hand, or that a saved agent
 * already watches. Null when the text is not such a link.
 */
export function linkedInSource(value: string): (CompetitorPage & { kind: "company" | "profile" }) | null {
  const typed = value.trim();
  try {
    const url = new URL(/^https?:\/\//i.test(typed) ? typed : `https://${typed}`);
    if (!/(?:^|\.)linkedin\.com$/i.test(url.hostname)) return null;
    // Links copied from an email, a phone or Sales Navigator carry one part
    // more, and a comma is what stood behind a pasted link.
    const [, section, slug] =
      url.pathname.match(/^\/(?:(?:comm|mwlite|m|sales|organization-guest)\/)?(company|school|showcase|in|pub)\/([^/,]+)/i) || [];
    if (!slug) return null;
    return {
      kind: /^(?:in|pub)$/i.test(section) ? "profile" : "company",
      name: decodeURIComponent(slug)
        .replace(/[-_]+/g, " ")
        .trim()
        .replace(/(^|\s)\p{Ll}/gu, (letter) => letter.toUpperCase()),
      url: `https://www.linkedin.com/${section.toLowerCase()}/${slug}`,
      website: "",
      followers: 0,
      logoUrl: "",
    };
  } catch {
    return null;
  }
}

/**
 * Puts found competitors into the list already on screen. A page that is
 * already there keeps its address, which the agent may be saved with, and only
 * gains its name and logo.
 */
export function mergeCompetitors(current: CompetitorPage[], found: CompetitorPage[]) {
  const updated = current.map((item) => {
    const match = item.followers ? undefined : found.find((page) => sameLinkedInPage(page.url, item.url));
    return match ? { ...match, url: item.url } : item;
  });
  return [
    ...updated,
    ...found.filter((page) => !current.some((item) => sameLinkedInPage(item.url, page.url))),
  ];
}
