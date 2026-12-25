import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";

mock.module("server-only", () => ({}));
mock.module("./runtime-config", () => ({ getAppBaseUrl: () => "https://omentir.com" }));

const {
  emailWasSkipped,
  scheduleSignupWelcomeEmail,
  sendDailyDigestEmail,
  sendInterestedLeadNotification,
  sendInvitePauseNotification,
  sendOwnerRequestNotification,
  sendReplyNotification,
  sendWorkspaceInviteEmail,
} = await import("./email");

type Call = { url: string; init: RequestInit };
let calls: Call[] = [];
let answers: Array<() => Response> = [];
const realFetch = globalThis.fetch;
const ENV_KEYS = ["POSTHOG_PROJECT_SECRET_API_KEY", "POSTHOG_API_HOST", "EMAIL_FROM", "RUN_LOCALLY", "APP_BASE_URL"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

beforeEach(() => {
  calls = [];
  answers = [];
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.POSTHOG_PROJECT_SECRET_API_KEY = "phs_test";
  globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = answers.shift();
    if (!next) throw new Error(`Unexpected fetch to ${String(url)}`);
    return next();
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function sentBody(call: Call) {
  return JSON.parse(String(call.init.body)) as Record<string, unknown>;
}

function header(call: Call, name: string) {
  return (call.init.headers as Record<string, string>)[name];
}

test("an owner notification goes to PostHog as the app built it, keyed so a retry cannot send it twice", async () => {
  answers.push(() => json(202, { message_id: "0190a4f2-0000-7000-8000-000000000001" }));

  const result = await sendReplyNotification({
    to: "owner@example.com",
    leadName: "Dana Reyes",
    campaignName: "Founders",
    body: "Sounds good, tell me more",
    idempotencyKey: "reply-key",
  });

  expect(result).toEqual({ id: "0190a4f2-0000-7000-8000-000000000001" });
  expect(calls).toHaveLength(1);
  const [call] = calls;
  expect(call.url).toBe("https://us.posthog.com/api/messaging/send/email/");
  expect(header(call, "Authorization")).toBe("Bearer phs_test");
  // The caller's claim releases and retries on failure; PostHog drops a repeat with this key.
  expect(header(call, "Idempotency-Key")).toBe("reply-key");
  const body = sentBody(call);
  expect(body.template_key).toBe("lead_reply");
  expect(body.to).toBe("owner@example.com");
  expect(body.from).toBe("Omentir <alerts@omentir.com>");
  expect(body.subject).toBe("Dana Reyes wrote back on LinkedIn");
  expect(String(body.html)).toContain("Sounds good, tell me more");
  expect(String(body.text)).toContain("Reply in Omentir: https://omentir.com/messages");
});

// Vansh picked these on 2026-12-23. Owners filter on the sender, so alerts and
// the digest must not follow whatever EMAIL_FROM the server happens to set.
test("each email comes from its own address: alerts@, notifications@ for the digest, hi@ for invites", async () => {
  process.env.EMAIL_FROM = "Omentir <other@omentir.com>";
  for (let i = 0; i < 6; i += 1) answers.push(() => json(202, { message_id: "m-1" }));
  const to = "owner@example.com";

  await sendReplyNotification({ to, leadName: "Dana", body: "Hi" });
  await sendInterestedLeadNotification({ to, lead: { name: "Dana" }, interestReason: "Asked for a call" });
  await sendOwnerRequestNotification({ to, lead: { name: "Dana" }, request: "A deck", message: "Send a deck", aiWillReply: true });
  await sendInvitePauseNotification({ to, resumeAtText: "Dec 24, 9:00 AM" });
  await sendDailyDigestEmail({
    to,
    day: "2026-12-23",
    stats: { newLeads: 1, invitesSent: 0, connectionsAccepted: 0, messagesSent: 0, repliesReceived: 0 },
  });
  delete process.env.EMAIL_FROM;
  await sendWorkspaceInviteEmail({
    to,
    inviterName: "Sam",
    workspaceName: "Acme",
    link: "https://omentir.com/invite/abc",
    expiresAt: "2026-12-30T00:00:00.000Z",
    needsOwnPlan: false,
  });

  expect(calls.map((call) => [sentBody(call).template_key, sentBody(call).from])).toEqual([
    ["lead_reply", "Omentir <alerts@omentir.com>"],
    ["interested_lead", "Omentir <alerts@omentir.com>"],
    ["owner_request", "Omentir <alerts@omentir.com>"],
    ["invite_pause_notification", "Omentir <alerts@omentir.com>"],
    ["daily_digest", "Omentir <notifications@omentir.com>"],
    ["workspace_invite", "Omentir <hi@omentir.com>"],
  ]);
});

// A self-hosted install has no right to send as omentir.com.
test("a self-hosted install sends alerts and the digest from its own address", async () => {
  process.env.RUN_LOCALLY = "TRUE";
  process.env.EMAIL_FROM = "Acme <crm@acme.test>";
  for (let i = 0; i < 2; i += 1) answers.push(() => json(202, { message_id: "m-1" }));

  await sendReplyNotification({ to: "owner@example.com", leadName: "Dana", body: "Hi" });
  await sendDailyDigestEmail({
    to: "owner@example.com",
    day: "2026-12-23",
    stats: { newLeads: 1, invitesSent: 0, connectionsAccepted: 0, messagesSent: 0, repliesReceived: 0 },
  });

  expect(calls.map((call) => sentBody(call).from)).toEqual(["Acme <crm@acme.test>", "Acme <crm@acme.test>"]);
});

// LinkedIn message IDs grew to about 273 characters on 2026-11-16. The keys
// built from them passed PostHog's limit of 255, so every reply email was
// refused and owners never heard that a lead had written back.
test("a reply with a long LinkedIn message ID still emails the owner, once per reply", async () => {
  const thread = `reply-user_workspace-lead-own_${"A".repeat(330)}`;
  const keyFor = async (idempotencyKey: string) => {
    answers.push(() => json(202, { message_id: "m-1" }));
    await sendReplyNotification({ to: "owner@example.com", leadName: "Dana", body: "Hi", idempotencyKey });
    return header(calls[calls.length - 1], "Idempotency-Key");
  };

  const first = await keyFor(`${thread}1`);

  expect(first).toMatch(/^[\x21-\x7e]{1,255}$/);
  // Reply sync reads the same reply again: PostHog must recognise the repeat.
  expect(await keyFor(`${thread}1`)).toBe(first);
  // The lead's next reply is a new email, though only the end of its ID differs.
  expect(await keyFor(`${thread}2`)).not.toBe(first);
});

test("a recipient PostHog will never deliver to resolves instead of throwing, so the caller keeps its claim", async () => {
  // Throwing here would release the digest claim and try the same dead address again.
  answers.push(() => json(422, { code: "recipient_suppressed", detail: "The address hard bounced." }));

  const result = await sendDailyDigestEmail({
    to: "gone@example.com",
    day: "2026-12-21",
    stats: { newLeads: 1, invitesSent: 2, connectionsAccepted: 0, messagesSent: 3, repliesReceived: 0 },
    idempotencyKey: "digest-ws-2026-12-21",
  });

  expect(result).toEqual({ notSent: "recipient_suppressed" });
});

test("a refusal a retry can fix throws with PostHog's code, so the caller's retry runs", async () => {
  answers.push(() => json(429, { code: "throttled", detail: "Slow down." }));

  await expect(
    sendReplyNotification({ to: "owner@example.com", leadName: "Dana", body: "Hi" }),
  ).rejects.toThrow("(throttled)");
});

test("the welcome email waits ten minutes, lands on the new user, and offers one-click unsubscribe", async () => {
  answers.push(() => json(202, { message_id: "m-1", status: "scheduled" }));
  const before = Date.now();

  const result = await scheduleSignupWelcomeEmail({
    to: "new@example.com",
    firstName: "Sam",
    userId: "user_123",
    eventId: "svix_1",
    unsubscribeUrl: "https://omentir.com/unsubscribe?t=abc",
  });

  expect(result).toEqual({ id: "m-1" });
  const body = sentBody(calls[0]);
  expect(body.template_key).toBe("signup_welcome");
  expect(body.from).toBe("Vansh from Omentir <hi@omentir.com>");
  expect(body.distinct_id).toBe("user_123");
  const delay = Date.parse(String(body.scheduled_at)) - before;
  expect(delay).toBeGreaterThanOrEqual(10 * 60 * 1000 - 1000);
  expect(delay).toBeLessThanOrEqual(10 * 60 * 1000 + 5000);
  // Gmail and Yahoo expect one-click unsubscribe on mail like this.
  expect(body.headers).toEqual({
    "List-Unsubscribe": "<https://omentir.com/unsubscribe?t=abc>",
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  });
  expect(header(calls[0], "Idempotency-Key")).toBe("signup-welcome-svix_1");
});

test("a failed welcome send comes back as { error } so the Clerk webhook answers 502 and Clerk retries", async () => {
  answers.push(() => json(503, { code: "delivery_unavailable" }));

  const result = await scheduleSignupWelcomeEmail({ to: "new@example.com", userId: "user_123" });

  expect(result).toEqual({ error: { message: expect.stringContaining("delivery_unavailable") } });
});

test("the lead photo is uploaded first and attached under the content ID the HTML points at", async () => {
  const photo = Buffer.from("fake-jpeg-bytes");
  const sha256 = createHash("sha256").update(photo).digest("hex");
  answers.push(() =>
    json(200, {
      files: [{ sha256, status: "upload", url: "https://bucket.s3.us-east-1.amazonaws.com/put", headers: { "x-amz-checksum-sha256": "abc" } }],
    }),
  );
  answers.push(() => new Response(null, { status: 200 }));
  answers.push(() => json(202, { message_id: "m-2" }));

  const result = await sendInterestedLeadNotification({
    to: "owner@example.com",
    lead: { name: "Dana Reyes", photo: { body: photo, contentType: "image/jpeg" } },
    interestSignal: "Can we talk Thursday?",
  });

  expect(result).toEqual({ id: "m-2" });
  expect(calls.map((call) => call.url)).toEqual([
    "https://us.posthog.com/api/messaging/attachments/uploads/",
    "https://bucket.s3.us-east-1.amazonaws.com/put",
    "https://us.posthog.com/api/messaging/send/email/",
  ]);
  expect(sentBody(calls[0])).toEqual({ files: [{ sha256, size: photo.byteLength }] });
  // The storage URL is signed for these exact headers; our PostHog key must not travel there.
  expect(calls[1].init.method).toBe("PUT");
  expect(calls[1].init.headers).toEqual({ "x-amz-checksum-sha256": "abc" });
  const body = sentBody(calls[2]);
  expect(body.attachments).toEqual([
    { sha256, filename: "lead-photo.jpg", content_type: "image/jpeg", content_id: "lead-photo" },
  ]);
  expect(String(body.html)).toContain('src="cid:lead-photo"');
});

// The digest and the reply mails go out from the scheduler, where every other
// customer waits behind a request that hangs.
test("a mail service that stops answering is given up after half a minute, wherever it stops", async () => {
  const photo = Buffer.from("fake-jpeg-bytes");
  const sha256 = createHash("sha256").update(photo).digest("hex");
  const answered = [
    () => json(200, { files: [{ sha256, status: "upload", url: "https://bucket.s3.us-east-1.amazonaws.com/put" }] }),
    () => new Response(null, { status: 200 }),
  ];
  const fakeFetch = globalThis.fetch;
  globalThis.fetch = ((url: string, init: RequestInit) =>
    answers.length ? fakeFetch(url, init) : new Promise((_, reject) => {
      calls.push({ url, init });
      if (!init.signal) reject(new Error("Nothing ends this request."));
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    })) as typeof fetch;
  const limits: number[] = [];
  const realTimeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => {
    limits.push(ms);
    return realTimeout.call(AbortSignal, 1);
  };

  try {
    for (const stopsAt of [0, 1, 2]) {
      calls = [];
      answers = answered.slice(0, stopsAt);
      await expect(sendInterestedLeadNotification({
        to: "owner@example.com",
        lead: { name: "Dana Reyes", photo: { body: photo, contentType: "image/jpeg" } },
        idempotencyKey: "interest-key",
      })).rejects.toThrow("timed out");
      expect(calls).toHaveLength(stopsAt + 1);
      expect(limits.at(-1)).toBe(30_000);
    }
  } finally {
    AbortSignal.timeout = realTimeout;
  }
  // The service may have taken the mail all the same. The caller tries again
  // with this key, and the service sends one mail for it.
  expect(header(calls[2], "Idempotency-Key")).toBe("interest-key");
});

test("without a PostHog secret key nothing is sent and callers see a skip", async () => {
  delete process.env.POSTHOG_PROJECT_SECRET_API_KEY;

  const result = await sendReplyNotification({ to: "owner@example.com", leadName: "Dana", body: "Hi" });

  expect(emailWasSkipped(result)).toBe(true);
  expect(calls).toHaveLength(0);
});

test("a self-hosted install never sends from omentir.com: without its own EMAIL_FROM it skips", async () => {
  process.env.RUN_LOCALLY = "TRUE";
  process.env.APP_BASE_URL = "http://localhost:3000";

  const result = await sendReplyNotification({ to: "owner@example.com", leadName: "Dana", body: "Hi" });

  expect(emailWasSkipped(result)).toBe(true);
  expect(calls).toHaveLength(0);
});
