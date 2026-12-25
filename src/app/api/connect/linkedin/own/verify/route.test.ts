import { afterAll, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { NextRequest } from "next/server";

mock.module("server-only", () => ({}));
let workspaceId = "owned-workspace";
let submitResult: unknown;
let submitError: Error | undefined;
let connectError: Error | undefined;
let deleteError: Error | undefined;
let live: { cookies: () => Promise<Record<string, string>> } | undefined;
let pending: Record<string, unknown> | null;
const submissions: Array<Record<string, unknown>> = [];
const connections: Array<Record<string, unknown>> = [];
const updates: Array<Record<string, unknown>> = [];
const deleted: string[] = [];
const closed: string[] = [];

class LoginError extends Error {
  constructor(readonly reason: string, message: string) {
    super(message);
  }
}
class ConnectError extends Error {}

const challenge = { pageUrl: "https://www.linkedin.com/checkpoint/challenge/x", action: "https://www.linkedin.com/checkpoint/challenge/verify", fields: [["challengeId", "x"]], codeField: "pin" };

mock.module("@/lib/server/auth", () => ({ auth: async () => ({ userId: "user-1" }) }));
mock.module("@/lib/server/active-workspace", () => ({ resolveActiveWorkspace: async () => ({ id: workspaceId }) }));
mock.module("@/lib/server/runtime-config", () => ({ getAppBaseUrl: () => "https://omentir.test" }));
mock.module("@/lib/request-rate-limit", () => ({ rateLimitRequestShared: async () => true }));
mock.module("@/lib/server/linkedin-own/login", () => ({
  LinkedInLoginError: LoginError,
  submitLinkedInChallenge: async (input: Record<string, unknown>) => {
    submissions.push(input);
    if (submitError) throw submitError;
    return submitResult;
  },
}));
mock.module("@/lib/server/linkedin-own/browser-login", () => ({
  getLiveBrowserLogin: () => live,
  closeLiveBrowserLogin: async (id: string) => { closed.push(id); },
  submitBrowserLinkedInChallenge: async (_live: unknown, input: Record<string, unknown>) => {
    submissions.push(input);
    if (submitError) throw submitError;
    return submitResult;
  },
}));
mock.module("@/lib/server/linkedin-own/pending-logins", () => ({
  MAX_CODE_ATTEMPTS: 5,
  loadPendingLogin: async (id: string, userId: string) => (pending && id === pending.id && userId === pending.userId ? pending : null),
  updatePendingLogin: async (id: string, input: Record<string, unknown>) => { updates.push({ id, ...input }); },
  deletePendingLogin: async (id: string) => {
    if (deleteError) throw deleteError;
    deleted.push(id);
  },
}));
const released: string[] = [];
mock.module("@/lib/server/linkedin-own/proxy-pool", () => ({
  releaseProxy: async (proxySessionId: string) => { released.push(proxySessionId); },
}));
mock.module("@/lib/server/linkedin-own/connect", () => ({
  LinkedInConnectError: ConnectError,
  connectOwnLinkedInAccount: async (input: Record<string, unknown>) => {
    connections.push(input);
    if (connectError) throw connectError;
    return { displayName: "Sam Owner" };
  },
}));

const { POST } = await import("./route");
const LOGIN_ID = "pending-login-id-000000000000";
function request(body: unknown = { loginId: LOGIN_ID, code: "123456" }) {
  return new NextRequest("https://omentir.test/api/connect/linkedin/own/verify", {
    method: "POST", headers: { origin: "https://omentir.test", "content-type": "application/json" }, body: JSON.stringify(body),
  });
}

beforeEach(() => {
  workspaceId = "owned-workspace";
  submitResult = { kind: "signed_in", cookies: { li_at: "AQED", JSESSIONID: '"ajax:1"' } };
  submitError = undefined;
  connectError = undefined;
  deleteError = undefined;
  live = undefined;
  pending = {
    id: LOGIN_ID, userId: "user-1", workspaceId: "owned-workspace", cookies: { JSESSIONID: '"ajax:1"' }, challenge,
    userAgent: "Mozilla/5.0 test", proxySessionId: "0123456789abcdef", timezone: "Asia/Kolkata",
    method: "email", attempts: 0,
  };
  submissions.length = 0;
  connections.length = 0;
  updates.length = 0;
  deleted.length = 0;
  closed.length = 0;
});

afterAll(() => {
  mock.restore();
});

test("the right code connects with the stored session details and clears the pending sign-in", async () => {
  const response = await POST(request());
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, displayName: "Sam Owner" });
  expect(submissions[0]).toMatchObject({ code: "123456", challenge, proxySessionId: "0123456789abcdef", userAgent: "Mozilla/5.0 test" });
  expect(deleted).toEqual([LOGIN_ID]);
  expect(connections).toEqual([{
    workspaceId: "owned-workspace", connectedByUserId: "user-1", cookieHeader: 'li_at=AQED; JSESSIONID="ajax:1"', userAgent: "Mozilla/5.0 test",
    proxySessionId: "0123456789abcdef", timezone: "Asia/Kolkata",
  }]);
});

test("the code step finishes on the static IP the sign-in started on", async () => {
  released.length = 0;
  pending = { ...pending!, proxyPort: 8001, proxyCountry: "IN" };
  expect((await POST(request())).status).toBe(200);
  expect(submissions[0]).toMatchObject({ proxySessionId: "0123456789abcdef", proxyPort: 8001, proxyCountry: "IN" });
  expect(connections[0]).toMatchObject({ proxySessionId: "0123456789abcdef", proxyPort: 8001, proxyCountry: "IN" });
  expect(released).toEqual(["0123456789abcdef"]);
});

test("a wrong code keeps the sign-in open and counts the attempt", async () => {
  submitResult = { kind: "challenge", cookies: { JSESSIONID: '"ajax:2"' }, challenge, method: "email", retryError: "That code didn't work." };
  const response = await POST(request());
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ needsVerification: true, loginId: LOGIN_ID, method: "email", error: "That code didn't work." });
  expect(updates[0]).toMatchObject({ id: LOGIN_ID, attempts: 1 });
  expect(deleted).toHaveLength(0);
  expect(connections).toHaveLength(0);
});

// Wrong codes of the first check used up the tries of the second, so its first
// right code was refused with "Too many verification attempts".
test("LinkedIn's next check starts with all its tries", async () => {
  pending = { ...pending!, attempts: 4 };
  submitResult = { kind: "challenge", cookies: {}, challenge, method: "authenticator" };
  expect((await POST(request())).status).toBe(200);
  expect(updates[0]).toMatchObject({ method: "authenticator", attempts: 0 });
});

// The answer to the last press got lost, so the page still shows the check
// before. Its used code was typed into the new one and called wrong. Such a
// press must not give the tries back either, or guessing would never end.
test("a press for a check LinkedIn has moved on from counts as that one, and leaves the tries alone", async () => {
  live = { cookies: async () => ({}) };
  pending = { ...pending!, method: "authenticator", attempts: 4 };
  submitResult = { kind: "challenge", method: "authenticator" };
  expect((await POST(request({ loginId: LOGIN_ID, code: "123456", method: "email" }))).status).toBe(200);
  expect(submissions[0]).toMatchObject({ method: "email" });
  expect(updates[0]).toMatchObject({ method: "authenticator", attempts: 4 });
});

// The browser on LinkedIn's check goes when the server restarts. Nothing showed
// how often that costs somebody their code.
test("a code step that ends early or a refused code leaves a line in the log, without the code", async () => {
  const log = spyOn(console, "warn").mockImplementation(() => {});
  const lines = () => log.mock.calls.flat().join(" ");
  try {
    pending = { ...pending!, challenge: undefined };
    const ended = await POST(request());
    expect([ended.status, (await ended.json()).restart]).toEqual([410, true]);
    expect(lines()).toContain("browser is gone");

    log.mockClear();
    live = { cookies: async () => ({}) };
    submitResult = { kind: "challenge", method: "email", retryError: "That code didn't work." };
    await POST(request());
    expect(lines()).toContain("email");
    expect(lines()).not.toContain("123456");
  } finally {
    log.mockRestore();
  }
});

test("someone else's or an expired sign-in cannot be continued", async () => {
  pending = { ...pending!, userId: "user-2" };
  const response = await POST(request());
  expect(response.status).toBe(410);
  expect((await response.json()).restart).toBe(true);
  expect(submissions).toHaveLength(0);
});

test("too many codes or a workspace switch end the sign-in", async () => {
  pending = { ...pending!, attempts: 5 };
  expect((await POST(request())).status).toBe(429);
  pending = { ...pending!, attempts: 0 };
  workspaceId = "other-workspace";
  expect((await POST(request())).status).toBe(409);
  expect(deleted).toEqual([LOGIN_ID, LOGIN_ID]);
  expect(submissions).toHaveLength(0);
});

// LinkedIn took the code, so it cannot be used again. The code step stayed up
// and answered every retry with "This sign-in expired".
test("a failure after LinkedIn accepted the code sends the person back to step one with the reason", async () => {
  connectError = new ConnectError("Your current plan supports up to 1 LinkedIn account.");
  const overLimit = await POST(request());
  expect(overLimit.status).toBe(400);
  expect(await overLimit.json()).toEqual({ error: "Your current plan supports up to 1 LinkedIn account.", restart: true });

  connectError = new Error("socket closed");
  expect(await (await POST(request())).json()).toEqual({ error: "Could not connect LinkedIn. Please try again.", restart: true });
});

test("a hiccup while tidying up does not waste a code LinkedIn accepted", async () => {
  deleteError = new Error("database unavailable");
  const response = await POST(request());
  expect(response.status).toBe(200);
  expect(connections).toHaveLength(1);
});

test("a browser that died ends the code step, a slow page does not", async () => {
  submitError = new Error("locator.click: Timeout 30000ms exceeded.");
  live = { cookies: async () => ({}) };
  // The next press picks this sign-in up where LinkedIn left it.
  expect(await (await POST(request())).json()).not.toHaveProperty("restart");
  expect([deleted, closed]).toEqual([[], []]);

  live = { cookies: async () => { throw new Error("Target page, context or browser has been closed"); } };
  expect((await (await POST(request())).json()).restart).toBe(true);
  expect([deleted, closed]).toEqual([[LOGIN_ID], [LOGIN_ID]]);
});

test("a malformed code is refused without closing the sign-in; a LinkedIn refusal closes it", async () => {
  submitError = new LoginError("malformed_code", "Enter the code exactly as LinkedIn shows it.");
  const malformed = await POST(request({ loginId: LOGIN_ID, code: "12" }));
  expect(malformed.status).toBe(400);
  expect(await malformed.json()).toMatchObject({ needsVerification: true, loginId: LOGIN_ID });
  expect(deleted).toHaveLength(0);

  // LinkedIn dropped the check and is back at its own sign-in. It had already
  // taken the password, so "Check your email and password" sent people looking
  // for a mistake they had not made.
  submitError = new LoginError("bad_credentials", "LinkedIn didn't accept that sign-in. Check your email and password and try again.");
  expect(await (await POST(request())).json()).toEqual({ error: "LinkedIn ended this check. Start the sign-in again.", restart: true });
  expect(deleted).toEqual([LOGIN_ID]);
  deleted.length = 0;

  submitError = new LoginError("unsupported_check", "LinkedIn wants a security puzzle.");
  const puzzle = await POST(request());
  expect(await puzzle.json()).toEqual({ error: "LinkedIn wants a security puzzle.", fallback: true, restart: true });
  expect(deleted).toEqual([LOGIN_ID]);

  // Tidying up failing as well must not hide what LinkedIn said.
  deleteError = new Error("database unavailable");
  expect((await (await POST(request())).json()).error).toBe("LinkedIn wants a security puzzle.");
});
