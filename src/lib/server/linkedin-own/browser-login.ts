// Signs in to LinkedIn with an email (or phone) and password in a real
// Chromium browser, then hands the resulting session cookies to the Voyager
// transport (transport.ts) that every later call uses.
//
// Why a browser at all: linkedin.com sits behind a JavaScript bot check.
// A plain fetch gets a 403 "Just a moment..." page (verified live), so the
// old fetch-and-scrape login in login.ts could never submit a password.
// A real browser passes that check the same way a person's own browser
// does. Checks a browser cannot pass either (puzzles, Cloudflare loops on
// a flagged IP) are reported, never worked around.
//
// - The password is typed into linkedin.com once and is never stored or
//   logged. What survives is the session cookie jar.
// - The browser runs through the account's proxy (its static IP from the
//   pool, or its sticky residential session), so the session is created
//   from the same IP every later Voyager call uses.
// - A verification check (email PIN, SMS, authenticator, app approval)
//   keeps the browser open in this process, one per person, for up to
//   13 minutes. That means the verify step must reach the same server
//   process that started the sign-in; the app already runs as one
//   standalone process, and the pacing queues in transport.ts make the
//   same assumption.
//
// login.ts still holds the shared error type and the challenge-page
// reader used to classify what the browser landed on.

import { existsSync } from "node:fs";
import type { Browser, BrowserContext, Page } from "playwright-core";
import {
  accountBlock,
  CODE_REJECTED,
  diagnostic,
  hasCodeError,
  hasSecurityPuzzle,
  hasVisibleLoginError,
  LinkedInLoginError,
  LOGIN_PAGE_URL,
  readChallengePage,
  statusFailure,
  textContent,
  type LoginFailureReason,
  type VerificationMethod,
} from "./login";
import { proxyIdentityOf, proxyUrlForSession, type ProxyIdentity } from "./transport";

const LOGIN_URL = LOGIN_PAGE_URL;
const FEED_URL = "https://www.linkedin.com/feed/";
// The ten minutes a person has for LinkedIn's check (pending-logins.ts), plus
// the sign-in before it and a check still running at the end.
const LIVE_TTL_MS = 13 * 60_000;
// Each open sign-in is a whole Chromium, about 200 MB, on the server that also
// runs the app.
const MAX_OPEN_BROWSERS = 4;
const OPEN_PAGE_TIMEOUT_MS = 15_000;
const POLL_MS = 1_500;
const POLL_ATTEMPTS = 25;
// Keep each poll bounded well inside HTTP proxy timeouts; the user can click
// "I approved it" again if they needed longer on their phone.
const APP_POLL_ATTEMPTS = 10;

export class NoBrowserAvailableError extends Error {
  constructor(message = "No Chromium browser is available for LinkedIn sign-in.") {
    super(message);
    this.name = "NoBrowserAvailableError";
  }
}

export type BrowserLoginOutcome =
  | { kind: "signed_in"; cookies: Record<string, string> }
  | {
      kind: "challenge";
      method: VerificationMethod;
      hint?: string;
      retryError?: string;
      // Live browser waiting on the check. Register it under the pending
      // login id with registerLiveBrowserLogin; not serializable.
      live: LiveBrowserLogin;
    };

export type LiveBrowserLogin = {
  page: BrowserPage;
  cookies: () => Promise<Record<string, string>>;
  close: () => Promise<void>;
  // Settles when Chromium is gone, also when the server killed it.
  gone?: Promise<void>;
  // That person started another sign-in since.
  replaced?: () => boolean;
  // When the browser closes by itself (openBrowser).
  expiresAt: number;
};

// The slice of a browser page this flow uses. The real implementation is
// a Playwright page; tests drive a fake with the same shape.
export interface BrowserPage {
  goto: (url: string) => Promise<void>;
  wait: (ms: number) => Promise<void>;
  url: () => string;
  // HTTP status of the last page load.
  status?: () => number | undefined;
  title: () => Promise<string>;
  html: () => Promise<string>;
  // Types into the first selector that exists. False when none does.
  typeFirst: (selectors: string[], value: string) => Promise<boolean>;
  // Clicks the first selector that exists. False when none does.
  clickFirst: (selectors: string[]) => Promise<boolean>;
}

export type BrowserLoginDeps = {
  launch?: (input: ProxyIdentity & { userAgent: string; timezone?: string }) => Promise<LiveBrowserLogin>;
  pause?: (ms: number) => Promise<void>;
};

const defaultPause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ------------------------------------------------------------- live store

// Each person's sign-in browser, known from the moment it starts.
type OpenBrowser = {
  ready: Promise<LiveBrowserLogin>;
  live?: LiveBrowserLogin;
  // The pending login waiting on it.
  loginId?: string;
  // This person started another sign-in since.
  replaced?: boolean;
  close: () => Promise<void>;
};
const openBrowsers = new Map<string, OpenBrowser>();

// Every sign-in browser starts here. Starting again first closes the one that
// person left behind, wherever it is, so nobody has two. None outlives its
// time either: one that nobody comes back to closes by itself, and one that
// was killed (the server runs out of memory) gives its place back.
function openBrowser(userId: string, launch: () => Promise<LiveBrowserLogin>): OpenBrowser {
  const earlier = openBrowsers.get(userId);
  if (!earlier && openBrowsers.size >= MAX_OPEN_BROWSERS) {
    throw new LinkedInLoginError("busy", "Several LinkedIn sign-ins are running right now. Try again in a few minutes.");
  }
  if (earlier) earlier.replaced = true;
  const launched = Promise.resolve(earlier?.close()).then(() => {
    if (browser.replaced) throw new Error("Replaced before its browser started.");
    return launch();
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closing: Promise<void> | undefined;
  const browser: OpenBrowser = {
    ready: launched.then((started) => {
      timer = setTimeout(browser.close, started.expiresAt - Date.now());
      timer.unref();
      void started.gone?.then(browser.close);
      return (browser.live = { ...started, close: browser.close, replaced: () => Boolean(browser.replaced) });
    }),
    close: () => (closing ??= (async () => {
      clearTimeout(timer);
      browser.loginId = undefined;
      await launched.then((started) => started.close()).catch(() => undefined);
      if (openBrowsers.get(userId) === browser) openBrowsers.delete(userId);
    })()),
  };
  openBrowsers.set(userId, browser);
  return browser;
}

const startedAnother = () => new LinkedInLoginError("replaced", "You started another LinkedIn sign-in. Finish that one.");

export function registerLiveBrowserLogin(id: string, live: LiveBrowserLogin) {
  for (const browser of openBrowsers.values()) if (browser.live === live) browser.loginId = id;
}

export function getLiveBrowserLogin(id: string) {
  return [...openBrowsers.values()].find((browser) => browser.loginId === id)?.live;
}

export async function closeLiveBrowserLogin(id: string) {
  await getLiveBrowserLogin(id)?.close();
}

// ---------------------------------------------------------------- launch

const BROWSER_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium-browser",
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
];

export function browserExecutable(env: NodeJS.ProcessEnv = process.env) {
  const configured = env.LINKEDIN_BROWSER_PATH?.trim() || env.LINKEDIN_BROWSER_EXECUTABLE?.trim();
  if (configured) return configured;
  return BROWSER_CANDIDATES.find((candidate) => existsSync(candidate));
}

function proxyOption(identity: ProxyIdentity) {
  const raw = proxyUrlForSession(identity);
  if (!raw) return undefined;
  const url = new URL(raw);
  return {
    server: `${url.protocol}//${url.host}`,
    ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
  };
}

async function launchBrowser(input: ProxyIdentity & { userAgent: string; timezone?: string }): Promise<LiveBrowserLogin> {
  const proxy = proxyOption(input);
  let browser: Browser;
  try {
    // Loaded on first use, not at module import: playwright-core is a heavy
    // native-adjacent dependency and route/unit-test imports of this module
    // must not pay for (or break on) it.
    const { chromium } = await import("playwright-core");
    browser = await chromium.launch({
      ...(browserExecutable() ? { executablePath: browserExecutable() } : {}),
      headless: process.env.LINKEDIN_BROWSER_HEADLESS !== "0",
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-blink-features=AutomationControlled"],
      timeout: 30_000,
    });
  } catch (error) {
    // Safe to log: the launch is not given the proxy login or the password.
    console.error("[linkedin-own] sign-in browser did not start:", error instanceof Error ? error.message : error);
    throw new NoBrowserAvailableError(
      "No Chromium browser is available for LinkedIn sign-in. Set LINKEDIN_BROWSER_PATH on the server.",
    );
  }
  const gone = new Promise<void>((resolve) => browser.once("disconnected", () => resolve()));
  const openPage = async () => {
    const context = await browser.newContext({
      userAgent: input.userAgent,
      locale: "en-US",
      viewport: { width: 1280, height: 800 },
      ...(input.timezone ? { timezoneId: input.timezone } : {}),
      ...(proxy ? { proxy } : {}),
    });
    // A time zone Chromium does not know only fails here.
    return { context, page: await context.newPage() };
  };
  try {
    // Killed at this point, all of it or only its page, Chromium sometimes
    // never answers, and that person's next sign-in waits for this one.
    const { context, page } = await Promise.race([
      openPage(),
      Promise.race([gone, defaultPause(OPEN_PAGE_TIMEOUT_MS)]).then(() => {
        throw new Error("The sign-in browser did not open its page.");
      }),
    ]);
    // The server can also end only the page when it runs out of memory.
    page.on("crash", () => void browser.close().catch(() => undefined));
    return {
      page: wrapPage(page),
      cookies: async () => cookiesOf(context),
      // Not the context first: a frozen Chromium never answers that, while
      // closing the browser kills it after 30 seconds.
      close: () => browser.close(),
      gone,
      expiresAt: Date.now() + LIVE_TTL_MS,
    };
  } catch (error) {
    await browser.close().catch(() => undefined);
    throw error;
  }
}

async function cookiesOf(context: BrowserContext) {
  return linkedInCookies(await context.cookies());
}

// Only cookies LinkedIn set. A bare endsWith("linkedin.com") would also keep
// cookies from a lookalike host such as evillinkedin.com.
export function linkedInCookies(all: Array<{ domain: string; name: string; value: string }>) {
  const cookies: Record<string, string> = {};
  for (const cookie of all) {
    const domain = cookie.domain.replace(/^\./, "").toLowerCase();
    if (domain === "linkedin.com" || domain.endsWith(".linkedin.com")) cookies[cookie.name] = cookie.value;
  }
  return cookies;
}

function wrapPage(page: Page): BrowserPage {
  // Read from the response and not from goto, which only throws when LinkedIn
  // sends an error status without a page.
  let status: number | undefined;
  page.on("response", (response) => {
    if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) status = response.status();
  });
  return {
    goto: async (url) => {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
    },
    wait: (ms) => page.waitForTimeout(ms),
    url: () => page.url(),
    status: () => status,
    title: () => page.title().catch(() => ""),
    html: () => page.content().catch(() => ""),
    typeFirst: async (selectors, value) => {
      for (const selector of selectors) {
        const locator = page.locator(selector).first();
        if (!(await locator.isVisible().catch(() => false))) continue;
        await locator.fill("", { timeout: 5_000 }).catch(() => undefined);
        await locator.pressSequentially(value, { delay: 45, timeout: 15_000 });
        return true;
      }
      return false;
    },
    clickFirst: async (selectors) => {
      for (const selector of selectors) {
        const locator = page.locator(selector).first();
        if (!(await locator.isVisible().catch(() => false))) continue;
        const navigation = page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 12_000 }).catch(() => undefined);
        // Waits for the page the click leads to. LinkedIn answers a sign-in
        // in two steps that can take several seconds each.
        await locator.click({ timeout: 30_000 });
        await Promise.race([navigation, page.waitForTimeout(3_000)]);
        return true;
      }
      return false;
    },
  };
}

// ------------------------------------------------------------- page state

const USERNAME_SELECTORS = ["#username", 'input[name="session_key"]', 'input[type="email"]'];
const ACCOUNT_CHOOSER_SELECTORS = [
  'button:has-text("Sign in using another account")',
  'a:has-text("Sign in using another account")',
  "button.signin-other-account",
];
const PASSWORD_SELECTORS = ["#password", 'input[name="session_password"]', 'input[type="password"]'];
const SUBMIT_SELECTORS = ['button[type="submit"]', 'input[type="submit"]'];
const CODE_SELECTORS = [
  "#input__email_verification_pin",
  "#input__phone_verification_pin",
  "#input__two_step_verification_pin",
  'input[name="pin"]',
  'input[name="verificationCode"]',
  'input[name="code"]',
  'input[autocomplete="one-time-code"]',
  'input[name="challenge"]',
];

const CLOUDFLARE = /just a moment|challenges\.cloudflare\.com|__cf_chl/i;

type PageState =
  | { kind: "signed_in" }
  | { kind: "challenge"; method: VerificationMethod; hint?: string; codeError?: boolean }
  | { kind: "failure"; reason: LoginFailureReason; message: string }
  | { kind: "waiting" };

export function classifyBrowserPage(input: {
  url: string;
  title: string;
  html: string;
  hasSession: boolean;
  submitted?: boolean;
  settledTicks?: number;
}): PageState {
  const { url, title, html, hasSession } = input;
  let path = url;
  try {
    path = new URL(url).pathname;
  } catch {
    // keep as is
  }
  const text = textContent(html);
  if (CLOUDFLARE.test(title) || CLOUDFLARE.test(html.slice(0, 4_000))) {
    return {
      kind: "failure",
      reason: "refused",
      message:
        "LinkedIn refused the sign-in request from Omentir, so password sign-in isn't available right now. Try again in a few minutes.",
    };
  }
  if (hasSession && !/\/checkpoint\//i.test(path)) return { kind: "signed_in" };
  // Read first: LinkedIn marks a wrong code the way it marks a wrong password.
  const challenge = readChallengePage(html, url);
  if (!challenge && hasVisibleLoginError(html)) {
    return {
      kind: "failure",
      reason: "bad_credentials",
      message: "LinkedIn didn't accept that sign-in. Check your email and password and try again.",
    };
  }
  const block = accountBlock(text);
  if (block) return { kind: "failure", reason: block.reason, message: block.message };
  if (challenge) {
    return {
      kind: "challenge",
      method: challenge.method,
      ...(challenge.hint ? { hint: challenge.hint } : {}),
      ...(hasCodeError(html) ? { codeError: true } : {}),
    };
  }
  if (/\/checkpoint\//i.test(path) && /linkedin app|approve|mobile app|tap yes|notification|check your phone/i.test(text)) {
    return { kind: "challenge", method: "app" };
  }
  if (hasSecurityPuzzle(html)) {
    return {
      kind: "failure",
      reason: "unsupported_check",
      message:
        "LinkedIn wants a security puzzle that can only be solved on linkedin.com. Sign in to LinkedIn in this browser once, then try again here.",
    };
  }
  // Still sitting on the login form after several poll ticks: LinkedIn kept the sign-in.
  if (input.submitted && (input.settledTicks ?? 0) >= 3 && /session_key/.test(html) && /session_password/.test(html)) {
    return {
      kind: "failure",
      reason: "bad_credentials",
      message: "LinkedIn didn't accept that sign-in. Check your email and password and try again.",
    };
  }
  return { kind: "waiting" };
}

async function readState(live: LiveBrowserLogin, submitted = false, settledTicks = 0): Promise<PageState> {
  const cookies = await live.cookies();
  return classifyBrowserPage({
    url: live.page.url(),
    title: await live.page.title(),
    html: await live.page.html(),
    hasSession: Boolean(cookies.li_at),
    submitted,
    settledTicks,
  });
}

// A page this flow has no answer for. LinkedIn's status says more than a
// guess, and the log gets what login.ts logs for the plain sign-in.
async function unexpectedPage(live: LiveBrowserLogin, step: string, message: string) {
  // Fails when the browser has closed, which looks like a page without its form.
  await live.cookies();
  const status = live.page.status?.();
  diagnostic(step, status ?? 0, live.page.url(), await live.page.html());
  return statusFailure(status) || new LinkedInLoginError("unexpected", message);
}

// Polls until the page settles into a state worth reporting. After a code
// (sentCodeFor) the same kind of check again means the code failed, at
// whatever address. Another kind is LinkedIn's next check.
async function settle(
  live: LiveBrowserLogin,
  pause: (ms: number) => Promise<void>,
  attempts = POLL_ATTEMPTS,
  previousChallengeUrl?: string,
  sentCodeFor?: VerificationMethod,
): Promise<BrowserLoginOutcome> {
  if (previousChallengeUrl) await pause(1_000);
  let appChallenge: Extract<PageState, { kind: "challenge" }> | undefined;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const state = await readState(live, true, attempt);
    if (state.kind === "signed_in") return finishSignIn(live);
    if (state.kind === "failure") throw new LinkedInLoginError(state.reason, state.message);
    if (state.kind === "challenge") {
      const retry = Boolean(previousChallengeUrl && samePath(live.page.url(), previousChallengeUrl));
      // App approval: the same check page stays up until the person
      // approves on their phone, so keep polling instead of reporting
      // the check again straight away. After a code it is a new check, which
      // they have not been asked for yet.
      if (retry && state.method === "app" && !sentCodeFor) {
        appChallenge = state;
        await pause(POLL_MS);
        continue;
      }
      // Give an in-flight PIN submit two poll cycles before concluding the
      // page stayed put, unless LinkedIn already rendered an error banner.
      if (retry && !state.codeError && attempt < 2) {
        await pause(POLL_MS);
        continue;
      }
      return {
        kind: "challenge",
        method: state.method,
        ...(state.hint ? { hint: state.hint } : {}),
        ...(state.method === sentCodeFor ? { retryError: CODE_REJECTED } : {}),
        live,
      };
    }
    await pause(POLL_MS);
  }
  // Still waiting on the phone approval when the poll budget ran out:
  // hand the check back so the person can confirm and poll again.
  if (appChallenge) {
    return {
      kind: "challenge",
      method: appChallenge.method,
      ...(appChallenge.hint ? { hint: appChallenge.hint } : {}),
      retryError: "LinkedIn hasn't confirmed your approval yet. Approve the sign-in in the LinkedIn app, then try again.",
      live,
    };
  }
  throw await unexpectedPage(live, "settle", "LinkedIn sign-in didn't finish. Try again later.");
}

function samePath(a: string, b: string) {
  try {
    return new URL(a).pathname === new URL(b).pathname;
  } catch {
    return false;
  }
}

async function finishSignIn(live: LiveBrowserLogin): Promise<BrowserLoginOutcome> {
  let cookies = await live.cookies();
  // Voyager calls need the csrf JSESSIONID. It is normally set by the
  // login pages; fetch the feed once if LinkedIn has not set it yet.
  if (!/^"?ajax:/.test(cookies.JSESSIONID || "")) {
    await live.page.goto(FEED_URL).catch(() => undefined);
    await live.page.wait(1_000).catch(() => undefined);
    cookies = await live.cookies();
  }
  if (!cookies.li_at || !/^"?ajax:/.test(cookies.JSESSIONID || "")) {
    throw new LinkedInLoginError("unexpected", "LinkedIn signed in but did not start a usable session. Try again.");
  }
  return { kind: "signed_in", cookies };
}

// ----------------------------------------------------------------- flows

export async function startBrowserLinkedInLogin(
  input: ProxyIdentity & { userId: string; email: string; password: string; userAgent: string; timezone?: string },
  deps: BrowserLoginDeps = {},
): Promise<BrowserLoginOutcome> {
  const pause = deps.pause || defaultPause;
  const browser = openBrowser(input.userId, () => (deps.launch || launchBrowser)({
    userAgent: input.userAgent,
    ...proxyIdentityOf(input),
    ...(input.timezone ? { timezone: input.timezone } : {}),
  }));
  try {
    const live = await browser.ready;
    await live.page.goto(LOGIN_URL).catch((error) => {
      throw statusFailure(live.page.status?.()) || error;
    });
    // Let the bot check run before touching the form.
    await pause(2_000);
    const landed = await readState(live);
    if (landed.kind === "failure") throw new LinkedInLoginError(landed.reason, landed.message);
    if (landed.kind === "signed_in") return finishSignIn(live);

    if (!(await live.page.typeFirst(USERNAME_SELECTORS, input.email.trim()))) {
      await live.page.clickFirst(ACCOUNT_CHOOSER_SELECTORS);
      await pause(800);
      if (!(await live.page.typeFirst(USERNAME_SELECTORS, input.email.trim()))) {
        const state = await readState(live);
        if (state.kind === "failure") throw new LinkedInLoginError(state.reason, state.message);
        throw await unexpectedPage(live, "page", "LinkedIn's sign-in page has changed. Omentir can't sign in with a password right now.");
      }
    }
    await live.page.typeFirst(PASSWORD_SELECTORS, input.password);
    await pause(600);
    if (!(await live.page.clickFirst(SUBMIT_SELECTORS))) {
      throw await unexpectedPage(live, "page", "LinkedIn's sign-in page has changed. Omentir can't sign in with a password right now.");
    }
    const outcome = await settle(live, pause);
    if (outcome.kind === "signed_in") await live.close().catch(() => undefined);
    return outcome;
  } catch (error) {
    await browser.close();
    throw browser.replaced ? startedAnother() : error;
  }
}

// Sends the code (or, for app approval, just waits for the approval) in
// the browser that is still sitting on LinkedIn's check page. The method is
// the check the person was looking at, which LinkedIn may have moved on from.
export async function submitBrowserLinkedInChallenge(
  live: LiveBrowserLogin,
  input: { code?: string; method: VerificationMethod },
  deps: BrowserLoginDeps = {},
): Promise<BrowserLoginOutcome> {
  return passCheck(live, input, deps).catch((error) => {
    throw live.replaced?.() ? startedAnother() : error;
  });
}

async function passCheck(
  live: LiveBrowserLogin,
  input: { code?: string; method: VerificationMethod },
  deps: BrowserLoginDeps,
): Promise<BrowserLoginOutcome> {
  const pause = deps.pause || defaultPause;
  const previousUrl = live.page.url();
  if (input.method !== "app") {
    const code = (input.code || "").replace(/\s+/g, "");
    if (!/^[A-Za-z0-9]{4,12}$/.test(code)) {
      throw new LinkedInLoginError("malformed_code", "Enter the code exactly as LinkedIn shows it.");
    }
    // LinkedIn took the code of an earlier press and moved on, but that answer
    // never reached the person: show its next check, a used code is no use there.
    const now = await readState(live);
    if (now.kind === "challenge" && now.method !== input.method) return settle(live, pause);
    if (!(await live.page.typeFirst(CODE_SELECTORS, code))) {
      // LinkedIn is between two pages, or this check has ended.
      const next = await settle(live, pause);
      if (next.kind !== "challenge" || next.method !== input.method) return next;
      throw await unexpectedPage(live, "verify", "LinkedIn's check page has changed. Start the sign-in again.");
    }
    await pause(400);
    await live.page.clickFirst(SUBMIT_SELECTORS);
    const outcome = await settle(live, pause, POLL_ATTEMPTS, previousUrl, input.method);
    if (outcome.kind === "signed_in") await live.close().catch(() => undefined);
    return outcome;
  }
  // App approval: nothing to type. Poll until LinkedIn lets the browser
  // through or the check times out on LinkedIn's side.
  const outcome = await settle(live, pause, APP_POLL_ATTEMPTS, previousUrl);
  if (outcome.kind === "signed_in") await live.close().catch(() => undefined);
  return outcome;
}
