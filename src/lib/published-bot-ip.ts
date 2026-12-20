import { ipInCidrs } from "./cidr";

/**
 * Search and AI companies publish the addresses their bots crawl from. A
 * request from one of those addresses really is that company's bot, whatever
 * its User-Agent says, so it may skip the site-wide human check. A bot that
 * only claims to be Googlebot is on no list and still gets the check.
 *
 * The address comes from cf-connecting-ip. That is trustworthy only because
 * the server takes web traffic from Cloudflare alone (GCP firewall rules
 * default-allow-http and default-allow-https). If the server is ever opened
 * to direct traffic again, this header can be forged and this must go.
 *
 * Left out on purpose: Google's user-triggered-fetchers.json. Those addresses
 * run Google customers' own code (Apps Script, Cloud), not Google's bots.
 */
const GOOGLE = "https://developers.google.com/static/search/apis/ipranges";
export const PUBLISHED_BOT_IP_LISTS: readonly string[] = [
  `${GOOGLE}/googlebot.json`,
  `${GOOGLE}/special-crawlers.json`,
  `${GOOGLE}/user-triggered-fetchers-google.json`,
  `${GOOGLE}/user-triggered-agents.json`,
  "https://www.bing.com/toolbox/bingbot.json",
  "https://openai.com/gptbot.json",
  "https://openai.com/searchbot.json",
  "https://openai.com/chatgpt-user.json",
  "https://claude.com/crawling/bots.json",
  "https://www.perplexity.ai/perplexitybot.json",
  "https://www.perplexity.ai/perplexity-user.json",
  "https://search.developer.apple.com/applebot.json",
  "https://duckduckgo.com/duckduckbot.json",
];

const REFRESH_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;
const COLD_START_WAIT_MS = 2000;
const FETCH_TIMEOUT_MS = 5000;

// The widest ranges on the real lists are /16 (IPv4) and /48 (IPv6). Anything
// wider is a broken or tampered list: 0.0.0.0/0 would let every visitor skip
// the check, so such rows are dropped.
const MIN_IPV4_BITS = 16;
const MIN_IPV6_BITS = 32;

type PrefixFile = {
  prefixes?: Array<{ ipv4Prefix?: unknown; ipv6Prefix?: unknown }>;
};

function narrowEnough(cidr: unknown, minBits: number): cidr is string {
  if (typeof cidr !== "string") return false;
  const bits = Number(cidr.slice(cidr.indexOf("/") + 1));
  return cidr.includes("/") && Number.isInteger(bits) && bits >= minBits;
}

export function usablePrefixes(payload: PrefixFile | null): string[] {
  const cidrs: string[] = [];
  for (const row of payload?.prefixes || []) {
    if (narrowEnough(row.ipv4Prefix, MIN_IPV4_BITS)) cidrs.push(row.ipv4Prefix);
    if (narrowEnough(row.ipv6Prefix, MIN_IPV6_BITS)) cidrs.push(row.ipv6Prefix);
  }
  return cidrs;
}

type Fetcher = (url: string, init: { signal: AbortSignal }) => Promise<Response>;

/** Exported for tests, which pass their own fetcher and list URLs. */
export function createPublishedBotIpCheck(
  fetcher: Fetcher = fetch,
  urls: readonly string[] = PUBLISHED_BOT_IP_LISTS,
) {
  const lists = new Map<string, string[]>();
  let nextRefreshAt = 0;
  let refreshing: Promise<void> | null = null;

  async function refresh(now: number) {
    await Promise.all(
      urls.map(async (url) => {
        try {
          const response = await fetcher(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
          if (!response.ok) return;
          const cidrs = usablePrefixes((await response.json()) as PrefixFile);
          // A failed or empty download keeps the last good copy of that list.
          if (cidrs.length > 0) lists.set(url, cidrs);
        } catch {
          // Keep the last good copy. A list that never loaded lets nobody through.
        }
      }),
    );
    nextRefreshAt = now + (lists.size === urls.length ? REFRESH_MS : RETRY_MS);
  }

  return async function isPublishedBotIp(ip: string | null | undefined, now = Date.now()) {
    if (!ip) return false;
    if (now >= nextRefreshAt && !refreshing) {
      refreshing = refresh(now).finally(() => {
        refreshing = null;
      });
    }
    // Only the first request after a restart waits for the lists, and only
    // briefly. Later refreshes run in the background on the copy in hand.
    if (lists.size === 0 && refreshing) {
      await Promise.race([refreshing, new Promise((resolve) => setTimeout(resolve, COLD_START_WAIT_MS))]);
    }
    for (const cidrs of lists.values()) {
      if (ipInCidrs(ip, cidrs)) return true;
    }
    return false;
  };
}

export const isPublishedBotIp = createPublishedBotIpCheck();
