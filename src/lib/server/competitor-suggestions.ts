import "server-only";

import {
  verifiedCompetitorPage,
  websiteHost,
  type CompanyPageResult,
} from "@/lib/competitor-pages";
import { findCompetitors } from "./ai";
import type { ProductProfile } from "./types";

const EXA_SEARCH_URL = "https://api.exa.ai/search";
const LOOKUP_FAILED =
  "Could not look up competitor pages. Try again in a minute, or add them yourself.";

async function companyPageResults(name: string, website: string, apiKey: string) {
  const search = () =>
    fetch(EXA_SEARCH_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey },
      body: JSON.stringify({
        query: `${name} ${website} LinkedIn company page`,
        includeDomains: ["linkedin.com"],
        numResults: 6,
        contents: { text: { maxCharacters: 10_000 } },
      }),
      signal: AbortSignal.timeout(15_000),
    });
  let response = await search();
  // One suggestion run sends up to 8 of these at once, which can trip the
  // provider's per-second limit.
  if (response.status === 429) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    response = await search();
  }
  if (!response.ok) throw new Error(`Company page search failed with status ${response.status}.`);
  const payload = (await response.json()) as { results?: CompanyPageResult[] };
  return payload.results || [];
}

/**
 * Competitor LinkedIn pages for the Steal Customers setup step, best first.
 * Every page returned was checked against that competitor's website. An empty
 * list means none could be proven, which the form tells the user.
 */
export async function suggestCompetitorPages(profile: ProductProfile | null) {
  if (!profile?.description?.trim()) {
    throw new Error("Add your product description in Workspace first, then try again.");
  }
  const apiKey = process.env.EXA_API_KEY?.trim();
  if (!apiKey) throw new Error("Competitor suggestions are not available right now. Add the pages yourself.");

  const ownSite = websiteHost(profile.websiteUrl || "");
  const found = await findCompetitors(profile).catch((error) => {
    console.error("[competitors] naming competitors failed:", error);
    throw new Error(LOOKUP_FAILED);
  });
  const competitors = found.filter(
    (competitor) => websiteHost(competitor.website) && websiteHost(competitor.website) !== ownSite,
  );
  const lookups = await Promise.allSettled(
    competitors.map(async ({ name, website }) =>
      verifiedCompetitorPage({ name, website }, await companyPageResults(name, website, apiKey)),
    ),
  );
  const failed = lookups.filter((lookup) => lookup.status === "rejected");
  for (const lookup of failed) console.error("[competitors] page lookup failed:", lookup.reason);
  // "We found none" would be untrue when the lookup itself was down.
  if (competitors.length && failed.length === lookups.length) {
    throw new Error(LOOKUP_FAILED);
  }
  const pages = lookups.flatMap((lookup) =>
    lookup.status === "fulfilled" && lookup.value ? [lookup.value] : [],
  );
  // Two names can lead to one page (a product and the company that owns it).
  return pages.filter((page, index) => pages.findIndex((other) => other.url === page.url) === index);
}
