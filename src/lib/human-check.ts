import { constantTimeEqual, signature } from "./local-session";

/**
 * Site-wide human check. A visitor passes Cloudflare Turnstile once on
 * HUMAN_CHECK_PATH and gets a signed pass cookie. While the pass is valid,
 * every page loads with no further check, so moving between pages never shows
 * it again. The pass is tied to the browser's User-Agent, so a cookie copied
 * into a bot with a different User-Agent does not work.
 */
export const HUMAN_CHECK_PATH = "/human-check";
export const HUMAN_PASS_COOKIE = "omentir_human";
export const HUMAN_PASS_SECONDS = 60 * 60 * 24 * 365;

// Next metadata image routes have no file extension but are not pages.
const METADATA_ROUTE = /\/(opengraph-image|twitter-image|icon|apple-icon)(-[\w]+)?$/;

/**
 * Search engines and link-preview bots cannot pass a human check. A Cloudflare
 * Transform Rule adds this header, set to HUMAN_CHECK_BOT_SECRET, only when
 * Cloudflare has verified the bot (cf.client.bot): Googlebot, Bingbot,
 * LinkedInBot, Twitterbot, Slackbot and others. A bot that only claims to be
 * Googlebot does not get it, and without the secret the header is useless.
 */
export const VERIFIED_BOT_HEADER = "x-omentir-verified-bot";

/**
 * Where the verified-bot header stands for one request. Logged with bot visits
 * (never the value itself) so a broken Cloudflare rule or server secret can be
 * told apart from outside.
 */
export function verifiedBotHeaderState(headerValue: string | null) {
  if (!headerValue) return "absent";
  const secret = process.env.HUMAN_CHECK_BOT_SECRET?.trim() || "";
  // A short or missing secret would be guessable, so treat it as off.
  if (secret.length < 24) return "no_server_secret";
  return constantTimeEqual(headerValue, secret) ? "valid" : "mismatch";
}

export function isCloudflareVerifiedBot(headerValue: string | null) {
  return verifiedBotHeaderState(headerValue) === "valid";
}

/** On only when both keys exist, so a deploy missing one never locks visitors out. */
export function humanCheckEnabled() {
  return Boolean(
    process.env.TURNSTILE_SECRET_KEY?.trim() && process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim(),
  );
}

/**
 * Every request to a page path is checked, whatever its method: Next renders
 * pages for POST and PUT too, so checking only GET would hand the full page to
 * anyone who sends POST. APIs, webhooks, OAuth discovery, and files with an
 * extension (robots.txt, sitemap.xml, agents.md, llms.txt) stay open so
 * integrations, AI agents and the Omentir MCP setup keep working.
 */
export function pathNeedsHumanCheck(path: string) {
  if (path === HUMAN_CHECK_PATH) return false;
  if (path.startsWith("/api/") || path.startsWith("/.well-known/")) return false;
  const lastSegment = path.slice(path.lastIndexOf("/") + 1);
  if (lastSegment.includes(".")) return false;
  if (METADATA_ROUTE.test(path)) return false;
  return true;
}

function passPayload(expiresAt: number, userAgent: string) {
  return `${expiresAt}:${userAgent}`;
}

export async function createHumanPass(secret: string, userAgent: string, now = Date.now()) {
  const expiresAt = Math.floor(now / 1000) + HUMAN_PASS_SECONDS;
  return `${expiresAt}.${await signature(passPayload(expiresAt, userAgent), secret)}`;
}

export async function verifyHumanPass(
  token: string | undefined,
  secret: string,
  userAgent: string,
  now = Date.now(),
) {
  if (!token || !secret) return false;
  const [expiresRaw, supplied, extra] = token.split(".");
  if (!expiresRaw || !supplied || extra !== undefined) return false;
  const expiresAt = Number(expiresRaw);
  if (!Number.isInteger(expiresAt) || expiresAt <= Math.floor(now / 1000)) return false;
  const expected = await signature(passPayload(expiresAt, userAgent), secret);
  return constantTimeEqual(supplied, expected);
}
