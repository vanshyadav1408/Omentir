/**
 * Deciding which LinkedIn page belongs to a competitor.
 *
 * Names and guessed addresses are not enough: linkedin.com/company/skylead is
 * an airline, not the outreach tool. So a page only counts when it states the
 * competitor's own website as its website.
 */

export type CompanyPageResult = { url?: string | null; text?: string | null };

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

/** The competitor's most followed LinkedIn page, or "" when none can be proven. */
export function verifiedCompetitorPage(website: string, results: CompanyPageResult[]) {
  const site = websiteHost(website);
  if (!site) return "";
  let best = { url: "", followers: 0 };
  for (const result of results) {
    const url = companyPageUrl(result.url || "");
    const text = result.text || "";
    const stated = statedWebsite(text);
    const followers = followerCount(text);
    if (!url || !stated || !sameSite(stated, site)) continue;
    if (followers >= MIN_COMPETITOR_FOLLOWERS && followers > best.followers) best = { url, followers };
  }
  return best.url;
}
