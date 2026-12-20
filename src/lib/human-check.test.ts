import { afterEach, describe, expect, test } from "bun:test";
import {
  createHumanPass,
  HUMAN_CHECK_PATH,
  HUMAN_PASS_SECONDS,
  isCloudflareVerifiedBot,
  verifiedBotHeaderState,
  pathNeedsHumanCheck,
  verifyHumanPass,
} from "./human-check";

const SECRET = "test-secret";
const CHROME = "Mozilla/5.0 Chrome/140";

describe("pathNeedsHumanCheck", () => {
  test("checks page loads", () => {
    expect(pathNeedsHumanCheck("/")).toBe(true);
    expect(pathNeedsHumanCheck("/pricing")).toBe(true);
    expect(pathNeedsHumanCheck("/blogs/some-post")).toBe(true);
    expect(pathNeedsHumanCheck("/overview")).toBe(true);
  });

  // Redirecting the check page to itself would loop forever.
  test("never checks the check page", () => {
    expect(pathNeedsHumanCheck(HUMAN_CHECK_PATH)).toBe(false);
  });

  // Webhooks, the MCP/agent API and OAuth discovery have no browser to pass a check.
  test("leaves APIs and integrations open", () => {
    expect(pathNeedsHumanCheck("/api/webhooks/whop")).toBe(false);
    expect(pathNeedsHumanCheck("/api/agent/v1/leads")).toBe(false);
    expect(pathNeedsHumanCheck("/.well-known/oauth-authorization-server")).toBe(false);
  });

  // AI apps read agents.md and llms.txt to set Omentir up; crawlers need robots and sitemap.
  test("leaves machine files open", () => {
    for (const path of ["/agents.md", "/pricing.md", "/llms.txt", "/robots.txt", "/sitemap.xml", "/agent.json"]) {
      expect(pathNeedsHumanCheck(path)).toBe(false);
    }
    expect(pathNeedsHumanCheck("/blogs/post/opengraph-image")).toBe(false);
  });

  // Next renders pages for POST and PUT too. If only GET were gated, a scraper
  // could read every page by sending POST (found in review, 2026-12-20).
  test("checks a page path whatever the method, since the path alone decides", () => {
    expect(pathNeedsHumanCheck("/login")).toBe(true);
    expect(pathNeedsHumanCheck("/pricing")).toBe(true);
  });
});

describe("human pass cookie", () => {
  test("a pass works for the browser that earned it", async () => {
    const pass = await createHumanPass(SECRET, CHROME);
    expect(await verifyHumanPass(pass, SECRET, CHROME)).toBe(true);
  });

  // "Only once per user": the pass must still be good long after it was issued.
  test("lasts about a year", async () => {
    const now = Date.now();
    const pass = await createHumanPass(SECRET, CHROME, now);
    const elevenMonths = now + 335 * 24 * 60 * 60 * 1000;
    const pastExpiry = now + (HUMAN_PASS_SECONDS + 60) * 1000;
    expect(await verifyHumanPass(pass, SECRET, CHROME, elevenMonths)).toBe(true);
    expect(await verifyHumanPass(pass, SECRET, CHROME, pastExpiry)).toBe(false);
  });

  // A bot that copies a real visitor's cookie but sends its own User-Agent is sent to the check.
  test("does not work from a different User-Agent", async () => {
    const pass = await createHumanPass(SECRET, CHROME);
    expect(await verifyHumanPass(pass, SECRET, "python-requests/2.32")).toBe(false);
  });

  test("rejects forged, edited or missing passes", async () => {
    const pass = await createHumanPass(SECRET, CHROME);
    const [expires, sig] = pass.split(".");
    expect(await verifyHumanPass(`${Number(expires) + 1000}.${sig}`, SECRET, CHROME)).toBe(false);
    expect(await verifyHumanPass(pass, "other-secret", CHROME)).toBe(false);
    expect(await verifyHumanPass(undefined, SECRET, CHROME)).toBe(false);
    expect(await verifyHumanPass("garbage", SECRET, CHROME)).toBe(false);
  });
});

describe("isCloudflareVerifiedBot", () => {
  const realSecret = process.env.HUMAN_CHECK_BOT_SECRET;
  const BOT_SECRET = "a".repeat(24) + "verified-bot-secret";
  afterEach(() => {
    if (realSecret === undefined) delete process.env.HUMAN_CHECK_BOT_SECRET;
    else process.env.HUMAN_CHECK_BOT_SECRET = realSecret;
  });

  // Google and link-preview bots must reach real pages or the site drops out of search.
  test("lets a request through when Cloudflare set the secret header", () => {
    process.env.HUMAN_CHECK_BOT_SECRET = BOT_SECRET;
    expect(isCloudflareVerifiedBot(BOT_SECRET)).toBe(true);
  });

  // Anyone can send the header; only the secret value proves Cloudflare added it.
  test("refuses a missing or wrong value", () => {
    process.env.HUMAN_CHECK_BOT_SECRET = BOT_SECRET;
    expect(isCloudflareVerifiedBot(null)).toBe(false);
    expect(isCloudflareVerifiedBot("1")).toBe(false);
    expect(isCloudflareVerifiedBot(`${BOT_SECRET}x`)).toBe(false);
  });

  // With no secret configured, the bypass must be off, not open to an empty header.
  test("is off without a long enough secret", () => {
    delete process.env.HUMAN_CHECK_BOT_SECRET;
    expect(isCloudflareVerifiedBot("")).toBe(false);
    process.env.HUMAN_CHECK_BOT_SECRET = "short";
    expect(isCloudflareVerifiedBot("short")).toBe(false);
  });

  // Logged with bot visits so a broken setup can be diagnosed from outside:
  // each cause (rule off, server secret missing, values differ) needs its own name.
  test("names each way the header setup can be wrong", () => {
    process.env.HUMAN_CHECK_BOT_SECRET = BOT_SECRET;
    expect(verifiedBotHeaderState(null)).toBe("absent");
    expect(verifiedBotHeaderState("something-else")).toBe("mismatch");
    expect(verifiedBotHeaderState(BOT_SECRET)).toBe("valid");
    delete process.env.HUMAN_CHECK_BOT_SECRET;
    expect(verifiedBotHeaderState(BOT_SECRET)).toBe("no_server_secret");
  });
});
