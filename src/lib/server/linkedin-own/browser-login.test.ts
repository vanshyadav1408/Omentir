import { afterAll, afterEach, expect, jest, mock, spyOn, test } from "bun:test";
import {
  classifyBrowserPage,
  closeLiveBrowserLogin,
  getLiveBrowserLogin,
  linkedInCookies,
  NoBrowserAvailableError,
  registerLiveBrowserLogin,
  startBrowserLinkedInLogin,
  submitBrowserLinkedInChallenge,
  type BrowserPage,
  type LiveBrowserLogin,
} from "./browser-login";
import { LinkedInLoginError } from "./login";

const LOGIN_HTML = `<html><head><title>LinkedIn Login</title></head><body>
<form action="/checkpoint/lg/login-submit"><input name="session_key"><input name="session_password" type="password"></form>
</body></html>`;

const LOGIN_ERROR_HTML = LOGIN_HTML.replace("<form", `<div id="error-for-password">Wrong email or password.</div><form`);

const PIN_HTML = `<html><head><title>Security Verification</title></head><body>
<p>To finish signing in please enter the verification code we sent to your email address.</p>
<form action="/checkpoint/challenge/verify" method="POST">
<input type="hidden" name="csrfToken" value="ajax:4242">
<input type="hidden" name="challengeId" value="AgE123">
<input name="pin" type="text">
</form></body></html>`;

// LinkedIn's email code page always carries this line, hidden until a code is
// wrong, so its words alone do not mean that one was.
const EMAIL_HTML = PIN_HTML.replace("</form>", `<p id="wrong-code-message" style="display: none">The code you entered is incorrect.</p></form>`);
const AUTHENTICATOR_HTML = PIN_HTML.replace("we sent to your email address", "from your authenticator app");
const APPROVE_HTML = `<html><head><title>Security Verification</title></head><body>
<p>Open the LinkedIn app on your phone and tap Yes to approve this sign-in.</p>
<form action="/checkpoint/challenge/verify" method="POST"><input type="hidden" name="challengeId" value="AgE124"></form></body></html>`;

const FEED_HTML = `<html><head><title>Feed</title></head><body>home</body></html>`;

// A scripted stand-in for the real Chromium page. The state moves the way
// LinkedIn moves it: submit on the login form lands on the feed, a PIN
// page, or back on the form with an error.
class FakePage implements BrowserPage {
  state: "login" | "pin" | "second" | "feed" | "cloudflare" | "puzzle" | "error" = "login";
  email = "";
  password = "";
  code = "";
  pinAfterLogin: boolean;
  closed = false;
  // LinkedIn shows the code page again at another address after a wrong code.
  movesOnWrongCode: boolean;
  pinAddress = "AgE123";
  // The HTTP status LinkedIn answers with. Chrome reports an empty error
  // answer as a failed load.
  answers?: number;
  emptyAnswer: boolean;
  // The check after the password, and the one a right code leads to at the
  // same address instead of signing in.
  check: string;
  secondCheck?: string;
  // LinkedIn has not answered the password yet.
  silent: boolean;
  endWait?: () => void;

  constructor(options: {
    pinAfterLogin?: boolean; start?: FakePage["state"]; movesOnWrongCode?: boolean; answers?: number; emptyAnswer?: boolean;
    check?: string; secondCheck?: string; silent?: boolean;
  } = {}) {
    this.pinAfterLogin = Boolean(options.pinAfterLogin);
    this.check = options.check || PIN_HTML;
    this.secondCheck = options.secondCheck;
    this.silent = Boolean(options.silent);
    this.movesOnWrongCode = Boolean(options.movesOnWrongCode);
    this.answers = options.answers;
    this.emptyAnswer = Boolean(options.emptyAnswer);
    if (options.start) this.state = options.start;
  }

  // As in Chrome, closing the browser fails a call that is running and every
  // later one.
  close() {
    this.closed = true;
    this.endWait?.();
  }
  use() {
    if (this.closed) throw new Error("Target page, context or browser has been closed");
  }

  async goto(url: string) {
    void url;
    this.use();
    if (this.emptyAnswer) throw new Error("page.goto: net::ERR_HTTP_RESPONSE_CODE_FAILURE");
  }
  async wait(ms: number) { void ms; }
  status() { return this.answers; }
  url() {
    if (this.state === "pin" || this.state === "second") return `https://www.linkedin.com/checkpoint/challenge/${this.pinAddress}`;
    if (this.state === "feed") return "https://www.linkedin.com/feed/";
    return "https://www.linkedin.com/login";
  }
  async title() {
    return this.state === "cloudflare" ? "Just a moment..." : "LinkedIn";
  }
  async html() {
    if (this.state === "pin") return this.check;
    if (this.state === "second") return this.secondCheck!;
    if (this.state === "feed") return FEED_HTML;
    if (this.state === "cloudflare") return `<html><head><title>Just a moment...</title></head><body>challenges.cloudflare.com</body></html>`;
    if (this.state === "puzzle") return `<html><body><iframe src="https://www.linkedin.com/checkpoint/challenge/arkose"></iframe></body></html>`;
    if (this.state === "error") return "<html><head></head><body></body></html>";
    return this.password === "wrong" ? LOGIN_ERROR_HTML : LOGIN_HTML;
  }
  async typeFirst(selectors: string[], value: string) {
    this.use();
    const joined = selectors.join(" ");
    if (this.state === "login" && joined.includes("session_key")) { this.email = value; return true; }
    if (this.state === "login" && joined.includes("session_password")) { this.password = value; return true; }
    if ((this.state === "pin" || this.state === "second") && joined.includes("pin")) { this.code = value; return true; }
    return false;
  }
  async clickFirst(selectors: string[]) { void selectors;
    this.use();
    if (this.state === "login") {
      if (this.silent) await new Promise<void>((resolve) => { this.endWait = resolve; });
      this.use();
      this.state = this.password === "wrong" ? "login" : this.pinAfterLogin ? "pin" : "feed";
      return true;
    }
    if (this.state === "pin") {
      if (this.code === "123456") {
        this.state = this.secondCheck ? "second" : "feed";
        this.code = "";
      }
      else if (this.movesOnWrongCode) this.pinAddress = "verify";
      return true;
    }
    return false;
  }
  cookies(): Record<string, string> {
    this.use();
    if (this.state === "feed") return { li_at: "AQEDsession", JSESSIONID: '"ajax:4242"' };
    return { JSESSIONID: '"ajax:4242"' };
  }
}

function liveFor(page: FakePage): LiveBrowserLogin {
  return {
    page,
    cookies: async () => page.cookies(),
    close: async () => page.close(),
    expiresAt: Date.now() + 60_000,
  };
}

function depsFor(page: FakePage) {
  return { launch: async () => liveFor(page), pause: async () => {} };
}

const INPUT = { userId: "user-1", email: " sam@example.com ", password: "correct horse", userAgent: "Mozilla/5.0 test", proxySessionId: "0123456789abcdef" };

// Signs in as far as the code step. The browsers left waiting there count
// towards the server's limit, so each test gives its own back.
const waiting: LiveBrowserLogin[] = [];
async function reachCodeStep(page = new FakePage({ pinAfterLogin: true }), userId = INPUT.userId) {
  const outcome = await startBrowserLinkedInLogin({ ...INPUT, userId }, depsFor(page));
  if (outcome.kind !== "challenge") throw new Error("expected a challenge");
  waiting.push(outcome.live);
  return outcome;
}
afterEach(async () => {
  for (const live of waiting.splice(0)) await live.close();
});
afterAll(() => { mock.restore(); });

test("email and password typed into the browser return the session jar", async () => {
  const page = new FakePage();
  const outcome = await startBrowserLinkedInLogin(INPUT, depsFor(page));
  expect(page.email).toBe("sam@example.com");
  expect(page.password).toBe("correct horse");
  expect(outcome.kind).toBe("signed_in");
  if (outcome.kind === "signed_in") expect(outcome.cookies).toMatchObject({ li_at: "AQEDsession", JSESSIONID: '"ajax:4242"' });
  expect(page.closed).toBe(true);
});

test("a PIN check keeps the browser open and the right code finishes sign-in", async () => {
  const page = new FakePage({ pinAfterLogin: true });
  const outcome = await startBrowserLinkedInLogin(INPUT, depsFor(page));
  expect(outcome.kind).toBe("challenge");
  if (outcome.kind !== "challenge") return;
  expect(outcome.method).toBe("email");
  expect(page.closed).toBe(false);

  registerLiveBrowserLogin("login-1", outcome.live);
  expect(getLiveBrowserLogin("login-1")).toBe(outcome.live);
  const result = await submitBrowserLinkedInChallenge(outcome.live, { code: "123 456", method: "email" }, depsFor(page));
  expect(result.kind).toBe("signed_in");
  expect(page.closed).toBe(true);
  await closeLiveBrowserLogin("login-1");
  expect(getLiveBrowserLogin("login-1")).toBeUndefined();
});

test("a wrong password is reported and the browser is closed", async () => {
  const page = new FakePage();
  const error = await startBrowserLinkedInLogin({ ...INPUT, password: "wrong" }, depsFor(page)).catch((caught) => caught);
  expect(error).toBeInstanceOf(LinkedInLoginError);
  expect((error as LinkedInLoginError).reason).toBe("bad_credentials");
  expect(page.closed).toBe(true);
});

test("a wrong code keeps the check open with a retry message", async () => {
  for (const check of [PIN_HTML, EMAIL_HTML]) {
    const page = new FakePage({ pinAfterLogin: true, check });
    const outcome = await reachCodeStep(page);
    const result = await submitBrowserLinkedInChallenge(outcome.live, { code: "000000", method: "email" }, depsFor(page));
    expect(result.kind).toBe("challenge");
    if (result.kind === "challenge") expect(result.retryError).toContain("didn't work");
    expect(page.closed).toBe(false);
  }
});

// The address was the only sign of a rejected code, so the first wrong code
// emptied the box and said nothing.
test("a wrong code is reported even when LinkedIn shows its code page at a new address", async () => {
  const page = new FakePage({ pinAfterLogin: true, movesOnWrongCode: true });
  const outcome = await reachCodeStep(page);
  const result = await submitBrowserLinkedInChallenge(outcome.live, { code: "000000", method: "email" }, depsFor(page));
  expect(result.kind === "challenge" && result.retryError).toContain("didn't work");
});

// LinkedIn marks a wrong code with the same classes and words as a wrong
// password. Read as a wrong password it ends the sign-in over one typo.
test("a wrong code on LinkedIn's own code page is not taken for a wrong password", () => {
  for (const line of ["The code you entered is incorrect. Please check your email and try again.", "Please enter a valid verification code."]) {
    expect(classifyBrowserPage({
      url: "https://www.linkedin.com/checkpoint/challenge/verify", title: "Security Verification | LinkedIn", hasSession: false, submitted: true,
      html: `<html><body><h1 class="content__header">Let's do a quick verification</h1>
        <form id="email-pin-challenge" action="/checkpoint/challenge/verify" method="post">
          <p class="form__subtitle">Please enter the verification code we sent to your email address.</p>
          <input name="pin" maxlength="6" id="input__email_verification_pin">
          <div id="email-pin-error" error-for="verificationPin" class="form__label--error">${line}</div>
          <button class="form__submit" type="submit">Submit</button>
        </form></body></html>`,
    })).toMatchObject({ kind: "challenge", method: "email", codeError: true });
  }
});

// Told that a right code was wrong, people asked for a new one instead of doing
// what LinkedIn wanted next. An approval was even waited on for 40 seconds
// before anyone was asked for it.
test("a right code that leads to a second check asks for that one at once, and is not called wrong", async () => {
  for (const [method, check, secondCheck, next] of [
    ["email", EMAIL_HTML, AUTHENTICATOR_HTML, "authenticator"],
    ["email", EMAIL_HTML, APPROVE_HTML, "app"],
    ["authenticator", AUTHENTICATOR_HTML, EMAIL_HTML, "email"],
  ] as const) {
    const page = new FakePage({ pinAfterLogin: true, check, secondCheck });
    const outcome = await reachCodeStep(page);
    expect(outcome.method).toBe(method);
    let waited = 0;
    const result = await submitBrowserLinkedInChallenge(outcome.live, { code: "123456", method }, { pause: async (ms) => { waited += ms; } });
    expect(result).toMatchObject({ kind: "challenge", method: next });
    expect(result).not.toHaveProperty("retryError");
    expect(waited).toBeLessThan(10_000);
  }
});

// The answer to the first press never reached them: LinkedIn was slow, or
// saving the new check failed.
test("pressing again after LinkedIn has moved on shows its next check, and does not spend the used code on it", async () => {
  const page = new FakePage({ pinAfterLogin: true, check: EMAIL_HTML, secondCheck: AUTHENTICATOR_HTML });
  const outcome = await reachCodeStep(page);
  await submitBrowserLinkedInChallenge(outcome.live, { code: "123456", method: "email" }, depsFor(page));
  const again = await submitBrowserLinkedInChallenge(outcome.live, { code: "123456", method: "email" }, depsFor(page));
  expect(again).toMatchObject({ kind: "challenge", method: "authenticator" });
  expect(again).not.toHaveProperty("retryError");
  expect(page.code).toBe("");
});

// The answer to the first press got lost while LinkedIn was still loading the
// page after a right code. A second press ended that sign-in as a changed page.
test("pressing again while LinkedIn is between two pages waits for the next one", async () => {
  const page = new FakePage({ pinAfterLogin: true });
  const outcome = await reachCodeStep(page);
  page.state = "error";
  let polls = 0;
  const pause = async () => { if ((polls += 1) === 5) page.state = "feed"; };
  expect((await submitBrowserLinkedInChallenge(outcome.live, { code: "123456", method: "email" }, { pause })).kind).toBe("signed_in");
});

// Handing the same check back forever would never tell anyone what is wrong.
test("a code page whose box cannot be found ends the sign-in and is logged", async () => {
  const page = new FakePage({ pinAfterLogin: true });
  const outcome = await reachCodeStep(page);
  page.typeFirst = async () => false;
  const log = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect(submitBrowserLinkedInChallenge(outcome.live, { code: "123456", method: "email" }, depsFor(page))).rejects.toThrow("check page has changed");
    expect(log).toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});

// LinkedIn's page moves on by itself once the person approves in the app, so
// by the time they say so it can already ask for a code nobody has typed yet.
test("approving in the app and then being asked for a code is not reported as a wrong code", async () => {
  const page = new FakePage({ pinAfterLogin: true });
  const outcome = await reachCodeStep(page);
  const result = await submitBrowserLinkedInChallenge(outcome.live, { method: "app" }, depsFor(page));
  expect(result).toMatchObject({ kind: "challenge", method: "email" });
  expect(result).not.toHaveProperty("retryError");
});

test("a malformed code is refused before anything is typed", async () => {
  const page = new FakePage({ pinAfterLogin: true });
  const outcome = await reachCodeStep(page);
  const error = await submitBrowserLinkedInChallenge(outcome.live, { code: "12", method: "email" }, depsFor(page)).catch((caught) => caught);
  // Its own reason: this is the only rejection that leaves LinkedIn's check
  // open, so the code step must be able to tell it from a real one.
  expect((error as LinkedInLoginError).reason).toBe("malformed_code");
  expect(page.code).toBe("");
});

// ---------------------------------------------------------- open browsers

// Only another sign-in closed it before. Each one holds about 200 MB, on a
// server that has run out of memory.
test("a browser nobody comes back to closes by itself, and a code still counts until then", async () => {
  jest.useFakeTimers();
  try {
    const page = new FakePage({ pinAfterLogin: true });
    const outcome = await reachCodeStep(page);
    registerLiveBrowserLogin("left-open", outcome.live);
    jest.advanceTimersByTime(59_000);
    expect(getLiveBrowserLogin("left-open")).toBe(outcome.live);
    expect(page.closed).toBe(false);
    jest.advanceTimersByTime(2_000);
    expect(page.closed).toBe(true);
    expect(getLiveBrowserLogin("left-open")).toBeUndefined();
  } finally {
    jest.useRealTimers();
  }
});

test("starting again closes the browser that person left waiting, and nobody else's", async () => {
  const [first, second, other] = [1, 2, 3].map(() => new FakePage({ pinAfterLogin: true }));
  registerLiveBrowserLogin("first", (await reachCodeStep(first)).live);
  registerLiveBrowserLogin("other", (await reachCodeStep(other, "user-2")).live);
  registerLiveBrowserLogin("second", (await reachCodeStep(second)).live);
  expect([first.closed, second.closed, other.closed]).toEqual([true, false, false]);
  expect(getLiveBrowserLogin("first")).toBeUndefined();
  expect(getLiveBrowserLogin("second")).toBeDefined();
});

// Someone reloads during a slow sign-in and starts again. The first one went on
// and reached its code step last, so the right code for the one on screen was
// refused with "This sign-in expired".
test("starting again ends the sign-in that person still has running, wherever it is", async () => {
  const waitsForLinkedIn = new FakePage({ silent: true });
  const running = startBrowserLinkedInLogin(INPUT, depsFor(waitsForLinkedIn)).catch((caught) => caught);
  while (!waitsForLinkedIn.endWait) await Bun.sleep(0);

  const stillStarting = new FakePage({ pinAfterLogin: true });
  let started!: () => void;
  const launch = () => new Promise<LiveBrowserLogin>((resolve) => { started = () => resolve(liveFor(stillStarting)); });
  const starting = startBrowserLinkedInLogin(INPUT, { launch, pause: async () => {} }).catch((caught) => caught);
  expect((await running as LinkedInLoginError).reason).toBe("replaced");
  expect(waitsForLinkedIn.closed).toBe(true);

  const onScreen = new FakePage({ pinAfterLogin: true });
  const latest = reachCodeStep(onScreen);
  started();
  expect((await starting as LinkedInLoginError).reason).toBe("replaced");
  registerLiveBrowserLogin("on-screen", (await latest).live);
  expect([stillStarting.closed, onScreen.closed]).toEqual([true, false]);
  expect(getLiveBrowserLogin("on-screen")).toBeDefined();
});

// It said "Please try again", and doing that ended the newer sign-in.
test("a code still being checked when that person starts again says so", async () => {
  const page = new FakePage({ pinAfterLogin: true });
  const outcome = await reachCodeStep(page);
  page.clickFirst = async () => {
    await new Promise<void>((resolve) => { page.endWait = resolve; });
    page.use();
    return true;
  };
  const checking = submitBrowserLinkedInChallenge(outcome.live, { code: "123456", method: "email" }, depsFor(page)).catch((caught) => caught);
  while (!page.endWait) await Bun.sleep(0);
  await reachCodeStep();
  expect((await checking as LinkedInLoginError).reason).toBe("replaced");
});

// Each start takes seconds on a busy server, and the last press waited for all.
test("a sign-in that was replaced before its browser started never starts one", async () => {
  const launch = mock(async () => liveFor(new FakePage()));
  const pressed = [1, 2, 3].map(() => startBrowserLinkedInLogin(INPUT, { launch, pause: async () => {} }).catch((caught) => caught));
  expect((await Promise.all(pressed)).map((result) => result.reason || result.kind)).toEqual(["replaced", "replaced", "signed_in"]);
  expect(launch).toHaveBeenCalledTimes(1);
});

// Chrome finds nothing on a page that is gone, which looks like a page without
// a Sign in button. The log then blamed LinkedIn for a change it never made.
test("a sign-in that ends because its browser closed is not logged as a changed LinkedIn page", async () => {
  const page = new FakePage();
  page.clickFirst = async () => { page.close(); return false; };
  const log = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const error = await startBrowserLinkedInLogin(INPUT, depsFor(page)).catch((caught) => caught);
    expect((error as Error).message).toContain("closed");
    expect(log).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});

// Four reloads during one slow sign-in turned everybody else away.
test("one person pressing again and again holds one place", async () => {
  let open = 0;
  let mostOpen = 0;
  let started = 0;
  const launch = async () => {
    started += 1;
    mostOpen = Math.max(mostOpen, (open += 1));
    const live = liveFor(new FakePage({ silent: true }));
    // Chromium takes a moment to stop.
    return { ...live, close: async () => { await live.close(); await Bun.sleep(1); open -= 1; } };
  };
  const pressed: Array<Promise<LinkedInLoginError>> = [];
  for (const press of [1, 2, 3, 4, 5]) {
    pressed.push(startBrowserLinkedInLogin(INPUT, { launch, pause: async () => {} }).catch((caught) => caught));
    while (started < press) await Bun.sleep(0);
  }
  for (const person of ["user-2", "user-3", "user-4"]) await reachCodeStep(undefined, person);
  expect((await startBrowserLinkedInLogin({ ...INPUT, userId: "user-5" }, depsFor(new FakePage())).catch((caught) => caught)).reason).toBe("busy");

  expect((await startBrowserLinkedInLogin(INPUT, depsFor(new FakePage()))).kind).toBe("signed_in");
  expect((await Promise.all(pressed)).map((error) => error.reason)).toEqual(Array(5).fill("replaced"));
  expect(mostOpen).toBe(1);
});

test("a burst of sign-ins cannot fill the server with browsers, and a finished one makes room", async () => {
  const open = await Promise.all([1, 2, 3, 4].map((person) => reachCodeStep(undefined, `user-${person}`)));
  const launch = mock(async () => liveFor(new FakePage()));
  const fifth = { ...INPUT, userId: "user-5" };
  const error = await startBrowserLinkedInLogin(fifth, { launch, pause: async () => {} }).catch((caught) => caught);
  expect((error as LinkedInLoginError).reason).toBe("busy");
  expect(launch).not.toHaveBeenCalled();

  await open[0].live.close();
  // Closing twice must not free a second place.
  await open[0].live.close();
  await reachCodeStep(undefined, "user-6");
  expect((await startBrowserLinkedInLogin(fifth, { launch, pause: async () => {} }).catch((caught) => caught)).reason).toBe("busy");
});

test("a browser that cannot start does not use up a place", async () => {
  const failing = { launch: async () => { throw new NoBrowserAvailableError(); }, pause: async () => {} };
  for (let person = 1; person <= 6; person += 1) {
    expect(await startBrowserLinkedInLogin({ ...INPUT, userId: `user-${person}` }, failing).catch((caught) => caught)).toBeInstanceOf(NoBrowserAvailableError);
  }
  expect((await startBrowserLinkedInLogin(INPUT, depsFor(new FakePage()))).kind).toBe("signed_in");
});

// The Playwright calls launchBrowser and its page make, answered by FakePage.
let chromium: {
  launchError?: Error; pageError?: Error; answerTakesMs?: number; frozen?: boolean;
  dies?: "opening its page" | "only its page, while opening it" | "before opening a page";
  page?: ConstructorParameters<typeof FakePage>[0];
} = {};
let chromiumClosed = 0;
let killChromium = () => {};
let crashPage = () => {};
let startLimit: number | undefined;
mock.module("playwright-core", () => ({
  chromium: {
    launch: async ({ timeout }: { timeout?: number }) => {
      startLimit = timeout;
      if (chromium.launchError) throw chromium.launchError;
      const page = new FakePage(chromium.page);
      const frame = {};
      let onResponse: ((response: unknown) => void) | undefined;
      const locator = (selector: string) => ({
        first: () => ({
          isVisible: async () => /session_key|session_password|"submit"/.test(selector),
          fill: async () => {},
          pressSequentially: async (value: string) => { await page.typeFirst([selector], value); },
          click: async ({ timeout }: { timeout: number }) => {
            if (timeout < (chromium.answerTakesMs || 0)) throw new Error(`locator.click: Timeout ${timeout}ms exceeded.`);
            await page.clickFirst([selector]);
          },
        }),
      });
      return {
        newContext: async () => (chromium.dies === "before opening a page" ? new Promise(() => {}) : {
          newPage: async () => {
            if (chromium.pageError) throw chromium.pageError;
            if (chromium.dies) {
              if (chromium.dies === "opening its page") killChromium();
              return new Promise(() => {});
            }
            return {
              on: (event: string, listener: (response?: unknown) => void) => {
                if (event === "response") onResponse = listener;
                if (event === "crash") crashPage = listener;
              },
              mainFrame: () => frame,
              goto: async () => {
                onResponse?.({ request: () => ({ isNavigationRequest: () => true }), frame: () => frame, status: () => page.answers || 200 });
                // The page's own files and frames answer too.
                onResponse?.({ request: () => ({ isNavigationRequest: () => false }), frame: () => frame, status: () => 404 });
                onResponse?.({ request: () => ({ isNavigationRequest: () => true }), frame: () => ({}), status: () => 404 });
                return null;
              },
              url: () => page.url(), title: () => page.title(), content: () => page.html(),
              waitForTimeout: async () => {}, waitForNavigation: async () => null, locator,
            };
          },
          cookies: async () => Object.entries(page.cookies()).map(([name, value]) => ({ domain: ".www.linkedin.com", name, value })),
          close: () => (chromium.frozen ? new Promise(() => {}) : Promise.resolve()),
        }),
        once: (_event: "disconnected", listener: () => void) => { killChromium = () => { page.close(); listener(); }; },
        close: async () => { chromiumClosed += 1; killChromium(); },
      };
    },
  },
}));
const real = { pause: async () => {} };

test("a page that cannot be opened does not leave its browser running", async () => {
  chromium = { pageError: new Error("Protocol error (Emulation.setTimezoneOverride): Invalid timezone") };
  chromiumClosed = 0;
  await expect(startBrowserLinkedInLogin({ ...INPUT, timezone: "x" }, real)).rejects.toThrow("Invalid timezone");
  expect(chromiumClosed).toBe(1);
});

// The server kills browsers when it runs out of memory. Their places stayed
// taken, up to all four of them. Killed while it opens its first page, Chromium
// sometimes never answers at all, and that place was gone until a restart.
test("a browser that is killed gives its place back at once, wherever the sign-in was", async () => {
  chromium = { dies: "opening its page" };
  expect(await startBrowserLinkedInLogin(INPUT, real).catch((caught) => caught)).toBeInstanceOf(Error);

  chromium = { page: { pinAfterLogin: true } };
  const outcome = await startBrowserLinkedInLogin(INPUT, real);
  if (outcome.kind !== "challenge") throw new Error("expected a challenge");
  registerLiveBrowserLogin("killed", outcome.live);
  killChromium();
  await Bun.sleep(0);
  expect(getLiveBrowserLogin("killed")).toBeUndefined();

  await Promise.all([2, 3, 4, 5].map((person) => reachCodeStep(undefined, `user-${person}`)));
});

// Out of memory, the server can also end only Chromium's page. The browser kept
// its place, and the right code was answered with "LinkedIn's page has changed".
test("a browser whose page crashed is closed and gives its place back", async () => {
  chromium = { page: { pinAfterLogin: true } };
  chromiumClosed = 0;
  const outcome = await startBrowserLinkedInLogin(INPUT, real);
  if (outcome.kind !== "challenge") throw new Error("expected a challenge");
  registerLiveBrowserLogin("crashed", outcome.live);
  crashPage();
  await Bun.sleep(0);
  expect(chromiumClosed).toBeGreaterThan(0);
  expect(getLiveBrowserLogin("crashed")).toBeUndefined();
});

// If the page dies while it opens, Chromium says nothing and the call never
// ends. That person could not sign in again until the app restarted.
test("a page that never opens ends that sign-in, and the person can start again", async () => {
  jest.useFakeTimers();
  try {
    for (const dies of ["only its page, while opening it", "before opening a page"] as const) {
      chromium = { dies };
      chromiumClosed = 0;
      let error: unknown;
      void startBrowserLinkedInLogin(INPUT, real).catch((caught) => { error = caught; });
      for (let second = 0; second < 30 && !error; second += 1) {
        for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
        jest.advanceTimersByTime(1_000);
      }
      expect(error).toBeInstanceOf(Error);
      expect(chromiumClosed).toBe(1);
    }
  } finally {
    jest.useRealTimers();
  }
  chromium = {};
  expect((await startBrowserLinkedInLogin(INPUT, real)).kind).toBe("signed_in");
});

// Ten minutes for the code, after a sign-in that can take a while itself.
test("the browser stays open for as long as a code is accepted, and not much longer", async () => {
  jest.useFakeTimers();
  chromium = { page: { pinAfterLogin: true } };
  chromiumClosed = 0;
  try {
    const outcome = await startBrowserLinkedInLogin(INPUT, real);
    if (outcome.kind !== "challenge") throw new Error("expected a challenge");
    registerLiveBrowserLogin("thirteen-minutes", outcome.live);
    jest.advanceTimersByTime(12 * 60_000);
    expect(getLiveBrowserLogin("thirteen-minutes")).toBe(outcome.live);
    jest.advanceTimersByTime(3 * 60_000);
    expect(getLiveBrowserLogin("thirteen-minutes")).toBeUndefined();
    await outcome.live.close();
    expect(chromiumClosed).toBe(1);
  } finally {
    jest.useRealTimers();
  }
});

// Asking a frozen Chromium to close its page first never returns, so the
// browser itself was never killed.
test("a frozen browser is still closed", async () => {
  chromium = { frozen: true };
  chromiumClosed = 0;
  expect((await startBrowserLinkedInLogin(INPUT, real)).kind).toBe("signed_in");
  expect(chromiumClosed).toBe(1);
});

// A click waits for the page it leads to. LinkedIn takes two steps to answer
// a password, so 8 seconds each ran past the old 15 second limit.
test("LinkedIn needing 16 seconds to answer the password is not a failed sign-in", async () => {
  chromium = { answerTakesMs: 16_000 };
  expect((await startBrowserLinkedInLogin(INPUT, real)).kind).toBe("signed_in");
});

// Playwright allows three minutes, and the person's page gives up after one.
test("a browser that hangs while starting is given up on while the person still waits", async () => {
  chromium = {};
  await startBrowserLinkedInLogin(INPUT, real);
  expect(startLimit).toBeLessThan(60_000);
});

test("the log says why the browser did not start, without the person's details", async () => {
  chromium = { launchError: new Error("error while loading shared libraries: libnss3.so") };
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await startBrowserLinkedInLogin(INPUT, real).catch((caught) => caught)).toBeInstanceOf(NoBrowserAvailableError);
    const lines = JSON.stringify(log.mock.calls);
    expect(lines).toContain("libnss3.so");
    expect(lines).not.toContain("sam@example.com");
    expect(lines).not.toContain(INPUT.password);
  } finally {
    log.mockRestore();
  }
});

// ------------------------------------------------- what LinkedIn answered

// It said LinkedIn's page had changed, which nobody can act on. The plain
// sign-in in login.ts already told these apart.
test("an address LinkedIn turns away is reported as that, not as a changed page", async () => {
  const log = spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (const [answers, reason] of [[403, "refused"], [429, "blocked"], [999, "blocked"]] as const) {
      for (const emptyAnswer of [false, true]) {
        const page = new FakePage({ start: "error", answers, emptyAnswer });
        const error = await startBrowserLinkedInLogin(INPUT, depsFor(page)).catch((caught) => caught);
        expect([answers, emptyAnswer, (error as LinkedInLoginError).reason]).toEqual([answers, emptyAnswer, reason]);
        expect(page.closed).toBe(true);
      }
    }
    const down = await startBrowserLinkedInLogin(INPUT, depsFor(new FakePage({ start: "error", answers: 503 }))).catch((caught) => caught);
    expect((down as LinkedInLoginError).message).toContain("Could not reach LinkedIn");
  } finally {
    log.mockRestore();
  }
});

test("the real browser page passes on the status LinkedIn answered with", async () => {
  chromium = { page: { start: "error", answers: 403 } };
  const log = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect((await startBrowserLinkedInLogin(INPUT, real).catch((caught) => caught)).reason).toBe("refused");
  } finally {
    log.mockRestore();
  }
});

// LinkedIn's own waiting page comes with a 403 and then lets a browser in.
test("an error status does not stop a sign-in whose form is there", async () => {
  expect((await startBrowserLinkedInLogin(INPUT, depsFor(new FakePage({ answers: 403 })))).kind).toBe("signed_in");
});

test("a page nobody planned for leaves its status and path in the log, never the person's details", async () => {
  const log = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const error = await startBrowserLinkedInLogin(INPUT, depsFor(new FakePage({ start: "error", answers: 200 }))).catch((caught) => caught);
    expect((error as LinkedInLoginError).reason).toBe("unexpected");
    const lines = log.mock.calls.flat().join(" ");
    expect(lines).toContain('"status":200');
    expect(lines).toContain('"path":"/login"');
    expect(lines).not.toContain("sam@example.com");
    expect(lines).not.toContain(INPUT.password);
  } finally {
    log.mockRestore();
  }
});

// Waiting does not lift a restriction, so "wait a while" was the wrong advice.
test("a restricted account is told what to do instead of to wait", () => {
  const state = classifyBrowserPage({
    url: "https://www.linkedin.com/checkpoint/challenge/AgE123", title: "LinkedIn", hasSession: false, submitted: true,
    html: "<html><body><h1>Access to your account has been temporarily restricted</h1><p>We need to verify your identity.</p></body></html>",
  });
  expect(state).toMatchObject({ kind: "failure", reason: "restricted" });
  if (state.kind === "failure") expect(state.message).toContain("linkedin.com");
});

test("LinkedIn's bot check page is a refusal, not a page change", async () => {
  const page = new FakePage({ start: "cloudflare" });
  const error = await startBrowserLinkedInLogin(INPUT, depsFor(page)).catch((caught) => caught);
  expect((error as LinkedInLoginError).reason).toBe("refused");
  expect(page.closed).toBe(true);
});

test("a security puzzle is reported, never worked around", async () => {
  const page = new FakePage({ start: "puzzle" });
  // The puzzle shows after submit in real life; here classification is
  // what matters, so check the classifier directly as well.
  expect(classifyBrowserPage({ url: page.url(), title: "LinkedIn", html: await page.html(), hasSession: false }).kind).toBe("failure");
  const error = await startBrowserLinkedInLogin(INPUT, depsFor(page)).catch((caught) => caught);
  expect(error).toBeInstanceOf(LinkedInLoginError);
});

test("live checkpoint login markup (hidden error slots, reCAPTCHA v3 badge, in-flight submit) does not misfire", () => {
  const liveCheckpointHtml = `<html><head><title>LinkedIn Login, Sign in | LinkedIn</title></head><body>
    <form method="post" class="login__form" action="/checkpoint/lg/login-submit">
      <div id="error-for-username" class="form__label--error hidden__imp" role="alert"> <!----> </div>
      <input id="username" name="session_key" type="email">
      <div id="error-for-password" class="form__label--error hidden__imp" role="alert"> <!----> </div>
      <input id="password" name="session_password" type="password">
    </form>
    <iframe title="reCAPTCHA" width="256" height="60" role="presentation" src="https://www.google.com/recaptcha/enterprise/anchor?size=invisible"></iframe>
    <code id="lix_pemberly_tracking_recaptcha_v3" style="display: none"><!--"enabled"--></code>
  </body></html>`;

  // Before typing: must stay in "waiting" so credentials can be entered, not
  // fail as a puzzle or wrong password.
  expect(
    classifyBrowserPage({
      url: "https://www.linkedin.com/checkpoint/lg/login",
      title: "LinkedIn Login, Sign in | LinkedIn",
      html: liveCheckpointHtml,
      hasSession: false,
    }),
  ).toEqual({ kind: "waiting" });

  // Immediately after clicking submit while the POST is still in flight
  // (settledTicks === 0): must wait for LinkedIn's response instead of
  // rejecting a valid sign-in.
  expect(
    classifyBrowserPage({
      url: "https://www.linkedin.com/checkpoint/lg/login",
      title: "LinkedIn Login, Sign in | LinkedIn",
      html: liveCheckpointHtml,
      hasSession: false,
      submitted: true,
      settledTicks: 0,
    }),
  ).toEqual({ kind: "waiting" });
});

test("only LinkedIn's own cookies are kept from the sign-in browser, so a lookalike host cannot plant cookies in the saved session", () => {
  expect(
    linkedInCookies([
      { domain: ".linkedin.com", name: "li_at", value: "session" },
      { domain: "www.linkedin.com", name: "JSESSIONID", value: "ajax:1" },
      { domain: "evillinkedin.com", name: "li_at", value: "planted" },
      { domain: ".notlinkedin.com", name: "bcookie", value: "planted" },
    ]),
  ).toEqual({ li_at: "session", JSESSIONID: "ajax:1" });
});
