import { ipInCidrs, ipv4ToInt } from "./cidr";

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
  "https://duckduckgo.com/duckassistbot.json",
  // Amazon's own bot page (developer.amazon.com/en/amazonbot) links to this domain.
  "https://amzndevresources.com/amazonbot/amazonbot-ip-addresses.json",
  "https://amzndevresources.com/amazonbot/searchbot-ip-addresses.json",
  "https://amzndevresources.com/amazonbot/amznuser-ip-addresses.json",
  "https://mistral.ai/mistralai-user-ips.json",
  "https://mistral.ai/mistralai-index-ips.json",
  "https://index.commoncrawl.org/ccbot.json",
  "https://www.linkup.so/linkupbot-ips.txt",
  "https://www.linkup.so/linkup-user-ips.txt",
  // Discord link previews.
  "https://cdn.discordapp.com/ipranges/discord.json",
];

/**
 * Companies that publish no list file but document their addresses.
 *
 * Meta: its crawler docs say to identify its bots by its own network,
 * AS32934, so these are the ranges that network announces (snapshot
 * 2026-12-20). They cover Meta AI's crawlers and the Facebook, Instagram and
 * WhatsApp link-preview fetchers. To refresh: the prefixes at
 * https://stat.ripe.net/data/announced-prefixes/data.json?resource=AS32934
 */
const META_NETWORK: readonly string[] = [
  "31.13.24.0/21", "31.13.64.0/18", "45.64.40.0/22", "57.141.0.0/24", "57.141.2.0/23",
  "57.141.4.0/23", "57.141.6.0/24", "57.141.8.0/24", "57.141.10.0/24", "57.141.12.0/23",
  "57.141.14.0/24", "57.141.16.0/22", "57.141.20.0/24", "57.141.22.0/24", "57.141.24.0/24",
  "57.144.0.0/14", "66.220.144.0/20", "69.63.176.0/20", "69.171.224.0/19", "74.119.76.0/22",
  "102.132.96.0/20", "103.4.96.0/22", "129.134.0.0/17", "157.240.0.0/17", "157.240.192.0/18",
  "163.70.128.0/17", "163.77.132.0/23", "163.77.136.0/23", "163.77.160.0/20", "173.252.64.0/18",
  "179.60.192.0/22", "185.60.216.0/22", "185.89.216.0/22", "204.15.20.0/22",
  "2620:0:1c00::/40", "2a03:2880::/32",
];

export const DOCUMENTED_BOT_RANGES: readonly string[] = [
  ...META_NETWORK,
  // X link previews (Twitterbot), from X's Cards troubleshooting guide.
  "199.16.156.0/22", "199.59.148.0/22", "192.133.76.0/22",
  // YouBot, from docs.you.com/youbot.
  "68.67.112.0/24",
  // Kagibot, from kagi.com/bot.
  "216.18.205.234/32", "35.212.27.76/32", "104.254.65.50/32", "209.151.156.194/32",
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

function usableRange(value: unknown): string | null {
  if (typeof value !== "string" || !/^[0-9a-f]*[.:][0-9a-f.:]*(\/\d{1,3})?$/i.test(value.trim())) return null;
  const range = value.trim();
  const ipv6 = range.includes(":");
  // Amazon lists bare addresses with no /32.
  const cidr = range.includes("/") ? range : `${range}/${ipv6 ? 128 : 32}`;
  const bits = Number(cidr.slice(cidr.indexOf("/") + 1));
  return bits >= (ipv6 ? MIN_IPV6_BITS : MIN_IPV4_BITS) ? cidr : null;
}

/** Reads a list in either published shape: Google-style JSON, or one range per line. */
export function parseBotIpList(body: string): string[] {
  let rows: unknown[];
  try {
    const payload = JSON.parse(body) as PrefixFile | null;
    rows = (payload?.prefixes || []).flatMap((row) => [row.ipv4Prefix, row.ipv6Prefix]);
  } catch {
    rows = body.split("\n");
  }
  return rows.map(usableRange).filter((cidr): cidr is string => cidr !== null);
}

// Every page request without a pass is looked up here, spam floods included,
// so IPv4 ranges are stored as numbers and each lookup only walks the ranges
// of the address's own family.
type Ranges = { v4: Array<[network: number, mask: number]>; v6: string[] };

function compileRanges(cidrs: readonly string[]): Ranges {
  const ranges: Ranges = { v4: [], v6: [] };
  for (const cidr of cidrs) {
    const slash = cidr.indexOf("/");
    const network = ipv4ToInt(cidr.slice(0, slash));
    if (network === null) {
      ranges.v6.push(cidr);
      continue;
    }
    const bits = Number(cidr.slice(slash + 1));
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    ranges.v4.push([(network & mask) >>> 0, mask]);
  }
  return ranges;
}

function inRanges(ip: string, ranges: Ranges) {
  const address = ipv4ToInt(ip);
  if (address === null) return ipInCidrs(ip, ranges.v6);
  return ranges.v4.some(([network, mask]) => (address & mask) >>> 0 === network);
}

type Fetcher = (url: string, init: { signal: AbortSignal }) => Promise<Response>;

/** Exported for tests, which pass their own fetcher and list URLs. */
export function createPublishedBotIpCheck(
  fetcher: Fetcher = fetch,
  urls: readonly string[] = PUBLISHED_BOT_IP_LISTS,
  fixedCidrs: readonly string[] = DOCUMENTED_BOT_RANGES,
) {
  const lists = new Map<string, Ranges>();
  const fixed = compileRanges(fixedCidrs);
  let nextRefreshAt = 0;
  let refreshing: Promise<void> | null = null;

  async function refresh(now: number) {
    await Promise.all(
      urls.map(async (url) => {
        try {
          const response = await fetcher(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
          if (!response.ok) return;
          const cidrs = parseBotIpList(await response.text());
          // A failed or empty download keeps the last good copy of that list.
          if (cidrs.length > 0) lists.set(url, compileRanges(cidrs));
        } catch {
          // Keep the last good copy. A list that never loaded lets nobody through.
        }
      }),
    );
    nextRefreshAt = now + (lists.size === urls.length ? REFRESH_MS : RETRY_MS);
  }

  return async function isPublishedBotIp(ip: string | null | undefined, now = Date.now()) {
    if (!ip) return false;
    if (inRanges(ip, fixed)) return true;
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
    for (const ranges of lists.values()) {
      if (inRanges(ip, ranges)) return true;
    }
    return false;
  };
}

export const isPublishedBotIp = createPublishedBotIpCheck();
