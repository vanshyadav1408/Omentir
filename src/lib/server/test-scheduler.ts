// Runs the real automation tick for tests. The database lives in memory
// (test-firestore.ts), the clock stands still until a test moves it, and
// LinkedIn is a small world a test can look at and change. The model, email and
// lead finding are replaced; everything else is the code that runs in production.
//
//   import { loadScheduler, startWorld, ... } from "./test-scheduler";
//   await loadScheduler();   // before any other app module, which needs await import()
//   beforeEach(() => startWorld());
//   workspace("w"); account("sender", "w"); campaign("c", "w"); lead("ada", "c");
//   await tick();
//   expect(linkedin.invites).toHaveLength(1);
import { mock, setDefaultTimeout, setSystemTime } from "bun:test";
import { firestore, resetFirestore, seed, stored, type Document } from "./test-firestore";
import type { OutreachInput } from "./outreach-events";
import type { ReplyIntentClassification } from "./ai";
import type { EmailSendResult } from "./email";
import type { runPeopleEngineForAgent } from "./people-engine";
import type { Agent, Campaign, CampaignEnrollment, CampaignStep, Lead, LinkedInAccount, Workspace, WorkspaceSettings } from "./types";

export * from "./test-firestore";

// Some tests run a month of ticks, which takes a busy machine a few seconds.
setDefaultTimeout(30_000);

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
// A Monday morning in UTC, clear of every daylight saving change.
export const MONDAY = Date.parse("2026-12-28T10:00:00.000Z");

let clock = MONDAY;
export const now = () => clock;
export const iso = (offset = 0) => new Date(clock + offset).toISOString();

export function setClock(ms: number) {
  clock = ms;
  setSystemTime(new Date(ms));
}

export function advance(ms: number) {
  setClock(clock + ms);
}

// The pauses between LinkedIn calls take no real time.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((run: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) =>
  realSetTimeout(run, 0, ...args)) as typeof setTimeout;

// Lets work that nobody awaits (a background task, a lead run) get on with it.
export async function settle(rounds = 50) {
  for (let round = 0; round < rounds; round += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

for (const name of ["AUTOMATION_DISABLED", "AUTOMATION_PAUSED", "AUTOMATION_DRY_RUN", "RUN_LOCALLY", "BYTEFUL_API_PUBLIC_KEY"]) {
  delete process.env[name];
}

let linkedInErrors: typeof import("./linkedin-errors");
let scheduler: typeof import("./automation");

// ---- LinkedIn ----

export type LinkedInCall = {
  operation:
    | "invite" | "message" | "withdraw" | "profile" | "sent invites"
    | "connections" | "inbox" | "find chat" | "history";
  account: string;
  // The other person's member id.
  person?: string;
  text?: string;
  // How many newer messages come before this page of the inbox.
  skipped?: number;
};
type ChatMessage = { id: string; text: string; at: number; fromOwner: boolean };

export const linkedin = {
  // What really reached LinkedIn.
  invites: [] as { account: string; to: string; note?: string; at: number }[],
  messages: [] as { account: string; to: string; text: string; at: number }[],
  withdrawn: [] as { account: string; to: string; at: number }[],
  calls: [] as (LinkedInCall & { at: number })[],
  incompleteInbox: false,
  // Runs before LinkedIn acts. Throw refused(...) and nothing happened there.
  before: undefined as undefined | ((call: LinkedInCall) => unknown),
  // Runs after LinkedIn acted, before the answer comes back. Throw timedOut()
  // and the send is real, but Omentir never hears about it.
  after: undefined as undefined | ((call: LinkedInCall) => unknown),
};

type LinkedInWorld = {
  pending: Map<string, number>;
  connections: string[];
  chats: Map<string, ChatMessage[]>;
};
const worlds = new Map<string, LinkedInWorld>();
// What a profile says besides a name, by member id.
export const profiles = new Map<string, Record<string, unknown>>();
let nextMessage = 0;

function world(account: string) {
  let found = worlds.get(account);
  if (!found) worlds.set(account, (found = { pending: new Map(), connections: [], chats: new Map() }));
  return found;
}

export const memberId = (person: string) => (person.startsWith("ACoAA") ? person : `ACoAA${person.padEnd(20, "0")}`);
export const profileUrl = (person: string) => `https://www.linkedin.com/in/${person}`;
const publicId = (member: string) => member.replace(/^ACoAA/, "").replace(/0+$/, "");
export const ownAccountId = (account: string) => (account.startsWith("own_") ? account : `own_ACoAA${account}`);

export function refused(status: number, type = "errors/unexpected", detail = "", retryAfterMs?: number) {
  return new linkedInErrors.LinkedInResponseError(status, `LinkedIn request failed: ${status}`, JSON.stringify({ type, detail }), retryAfterMs);
}

export const timedOut = () => new Error("The operation timed out.");

function addMessage(account: string, person: string, text: string, fromOwner: boolean, at = clock) {
  const { chats } = world(ownAccountId(account));
  const message = { id: `message-${++nextMessage}`, text, at, fromOwner };
  chats.set(memberId(person), [...(chats.get(memberId(person)) ?? []), message]);
  return message.id;
}

export const leadWrites = (person: string, text: string, account = "sender", at?: number) =>
  addMessage(account, person, text, false, at);
export const ownerWrites = (person: string, text: string, account = "sender", at?: number) =>
  addMessage(account, person, text, true, at);

export function acceptsInvite(person: string, account = "sender") {
  const { pending, connections } = world(ownAccountId(account));
  pending.delete(memberId(person));
  connections.unshift(memberId(person));
}

// An invite LinkedIn shows as pending although no test sent it.
export function invitePending(person: string, sentAt = clock, account = "sender") {
  world(ownAccountId(account)).pending.set(memberId(person), sentAt);
}

export const isPending = (person: string, account = "sender") =>
  world(ownAccountId(account)).pending.has(memberId(person));

function page<T>(items: T[], query: URLSearchParams) {
  const limit = Number(query.get("limit")) || 100;
  const start = Number(query.get("cursor")) || 0;
  return { items: items.slice(start, start + limit), cursor: start + limit < items.length ? String(start + limit) : null };
}

async function answer<T>(call: LinkedInCall, act: () => T) {
  linkedin.calls.push({ ...call, at: clock });
  await linkedin.before?.(call);
  const result = act();
  await linkedin.after?.(call);
  return result;
}

const chatId = (account: string, person: string) => `${account}~c~${person}`;

function chatMessages(account: string, person: string) {
  return (world(account).chats.get(person) ?? []).map((message) => ({
    id: message.id,
    chat_id: chatId(account, person),
    account_id: account,
    text: message.text,
    timestamp: new Date(message.at).toISOString(),
    is_sender: message.fromOwner,
    sender_id: message.fromOwner ? account.replace("own_", "") : person,
    sender_name: message.fromOwner ? "Owner" : publicId(person),
    sender: message.fromOwner ? undefined : { provider_id: person, profile_url: profileUrl(publicId(person)), name: publicId(person) },
    attendee_provider_id: person,
    attendee_profile_url: profileUrl(publicId(person)),
    attendee_name: publicId(person),
  }));
}

async function answerRequest(account: string, path: string, init?: RequestInit) {
  const url = new URL(path, "http://linkedin.test");
  const { pathname, searchParams: query } = url;
  const method = init?.method ?? "GET";
  const { pending, connections, chats } = world(account);

  if (method === "POST" && pathname === "/api/v1/users/invite") {
    const body = JSON.parse(String(init?.body)) as { provider_id: string; message?: string };
    const person = body.provider_id;
    return answer({ operation: "invite", account, person, text: body.message }, () => {
      pending.set(person, clock);
      linkedin.invites.push({ account, to: person, note: body.message, at: clock });
      return { id: `invite-${person}` };
    });
  }
  if (method === "POST" && pathname === "/api/v1/chats") {
    const body = init?.body as FormData;
    const person = String(body.get("attendees_ids"));
    const text = String(body.get("text"));
    return answer({ operation: "message", account, person, text }, () => {
      linkedin.messages.push({ account, to: person, text, at: clock });
      return { message_id: addMessage(account, person, text, true), chat_id: chatId(account, person) };
    });
  }
  if (pathname === "/api/v1/users/invite/sent") {
    return answer({ operation: "sent invites", account }, () =>
      page([...pending].map(([person, sentAt]) => ({
        id: person,
        invited_user_id: person,
        invited_user_public_id: publicId(person),
        parsed_datetime: new Date(sentAt).toISOString(),
      })), query));
  }
  if (method === "DELETE" && pathname.startsWith("/api/v1/users/invite/sent/")) {
    const person = decodeURIComponent(pathname.split("/").at(-1)!);
    return answer({ operation: "withdraw", account, person }, () => {
      pending.delete(person);
      linkedin.withdrawn.push({ account, to: person, at: clock });
    });
  }
  if (pathname === "/api/v1/users/relations") {
    return answer({ operation: "connections", account }, () =>
      page(connections.map((person) => ({
        provider_id: person,
        public_identifier: publicId(person),
        public_profile_url: profileUrl(publicId(person)),
        name: publicId(person),
      })), query));
  }
  if (pathname === "/api/v1/messages") {
    return answer({ operation: "inbox", account, skipped: Number(query.get("cursor")) || 0 }, () => {
      const since = Number(query.get("since")) || 0;
      const items = [...chats.keys()]
        .flatMap((person) => chatMessages(account, person))
        .filter((message) => Date.parse(message.timestamp) >= since)
        .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
      return { ...page(items, query), incomplete: linkedin.incompleteInbox };
    });
  }
  const attendee = pathname.match(/^\/api\/v1\/chat_attendees\/([^/]+)\/chats$/);
  if (attendee) {
    const person = decodeURIComponent(attendee[1]);
    return answer({ operation: "find chat", account, person }, () => {
      const last = chats.get(person)?.at(-1);
      if (!last) throw refused(404, "errors/resource_not_found", "Attendee not found");
      return { items: [{ id: chatId(account, person), account_id: account, timestamp: new Date(last.at).toISOString() }] };
    });
  }
  if (/^\/api\/v1\/chats\/[^/]+$/.test(pathname)) return { account_id: account };
  const history = pathname.match(/^\/api\/v1\/chats\/([^/]+)\/messages$/);
  if (history) {
    const person = decodeURIComponent(history[1]).split("~")[2];
    if (method === "POST") {
      const text = String((init?.body as FormData).get("text"));
      return answer({ operation: "message", account, person, text }, () => {
        linkedin.messages.push({ account, to: person, text, at: clock });
        return { id: addMessage(account, person, text, true) };
      });
    }
    return answer({ operation: "history", account, person }, () =>
      page(chatMessages(account, person).reverse(), query));
  }
  const profile = pathname.match(/^\/api\/v1\/users\/([^/]+)$/);
  if (profile) {
    const person = memberId(decodeURIComponent(profile[1]));
    return answer({ operation: "profile", account, person }, () => ({
      provider_id: person,
      public_identifier: publicId(person),
      first_name: publicId(person),
      last_name: "Lead",
      network_distance: connections.includes(person) ? "DISTANCE_1" : "DISTANCE_2",
      ...profiles.get(person),
    }));
  }
  if (pathname === "/api/v1/linkedin/search/parameters") return { items: [] };
  throw new Error(`The test LinkedIn does not answer ${method} ${pathname}.`);
}

// ---- The model, lead finding, email, and what is only recorded ----

const classification: ReplyIntentClassification = {
  intent: "neutral",
  confidence: 0.9,
  reason: "",
  nextStepHint: "",
  ownerRequest: "",
};

type Written = (input: object) => Promise<string>;
type Model = {
  note: Written;
  message: Written;
  reply: Written;
  classify: (input: object) => Promise<ReplyIntentClassification>;
};
const defaultModel: Model = {
  note: async () => "Hi, saw your work on pricing.",
  message: async () => "Hello there, a quick question.",
  reply: async () => "Thanks for getting back to me.",
  classify: async () => classification,
};
// Replace one of these to change what the model writes, or to make it fail.
export const model = {
  ...defaultModel,
  calls: [] as { kind: keyof Model; input: object }[],
};

function asked(kind: keyof Model) {
  return (input: object) => {
    model.calls.push({ kind, input });
    return model[kind](input);
  };
}

export const classified = (patch: Partial<ReplyIntentClassification>) => async () => ({ ...classification, ...patch });

type LeadRunInput = Parameters<typeof runPeopleEngineForAgent>[0];
type LeadRunResult = Awaited<ReturnType<typeof runPeopleEngineForAgent>>;
export const leadFinding = {
  runs: [] as { agentId: string; startedAt: number }[],
  // What one lead run does. Throw to make it crash.
  run: (async () => ({ leadsAdded: 0 })) as (
    agent: Agent,
    input: LeadRunInput,
  ) => Promise<Pick<LeadRunResult, "leadsAdded"> & Partial<LeadRunResult>>,
};

export const emails = [] as { kind: string; to: string; input: Record<string, unknown> }[];
// What the mail service answers to a kind of email. Without one it takes the email.
export const emailAnswers = new Map<string, () => EmailSendResult>();
const emailed = (kind: string) => async (input: { to: string }) => {
  emails.push({ kind, to: input.to, input: { ...input } });
  return emailAnswers.get(kind)?.() ?? { id: `email-${emails.length}` };
};

// Everything handed to the outreach event log (accepted, outbound, decision...).
export const events = [] as OutreachInput[];

// Puts the replacements in place, then loads the scheduler. A function, because
// bun's isolated runner does not wait for a module that awaits while it loads.
export async function loadScheduler() {
  mock.module("server-only", () => ({}));
  const firebase = await import("./firebase");
  mock.module("./firebase", () => ({ ...firebase, getDb: () => firestore }));
  linkedInErrors = await import("./linkedin-errors");
  const router = await import("./linkedin-own/router");
  mock.module("./linkedin-own/router", () => ({
    ...router,
    ownLinkedInRequest: (account: string, path: string, init?: RequestInit) => answerRequest(account, path, init),
  }));
  const ai = await import("./ai");
  mock.module("./ai", () => ({
    ...ai,
    draftConnectionNote: asked("note"),
    draftCampaignMessage: asked("message"),
    draftCampaignReplyMessage: asked("reply"),
    classifyReplyIntent: asked("classify"),
  }));
  const people = await import("./people-engine");
  mock.module("./people-engine", () => ({
    ...people,
    runPeopleEngineForAgent: async (input: LeadRunInput) => {
      leadFinding.runs.push({ agentId: input.agent.id, startedAt: clock });
      return { signalsObserved: 0, timeBudgetExpired: false, filterCapReached: false, ...(await leadFinding.run(input.agent, input)) };
    },
  }));
  const email = await import("./email");
  mock.module("./email", () => ({
    ...email,
    sendReplyNotification: emailed("reply"),
    sendInterestedLeadNotification: emailed("interested"),
    sendOwnerRequestNotification: emailed("owner request"),
    sendInvitePauseNotification: emailed("invite pause"),
    sendDailyDigestEmail: emailed("digest"),
  }));
  const outreachEvents = await import("./outreach-events");
  mock.module("./outreach-events", () => ({
    ...outreachEvents,
    recordOutreach: async (input: OutreachInput | OutreachInput[]) => {
      events.push(...[input].flat());
    },
  }));
  const avatars = await import("./lead-avatar-cache");
  mock.module("./lead-avatar-cache", () => ({ ...avatars, queueLeadAvatarPersist: () => undefined }));
  const posthog = await import("@/lib/posthog-server");
  mock.module("@/lib/posthog-server", () => ({ ...posthog, capturePostHogEvent: async () => undefined }));
  const platformStats = await import("./platform-stats");
  mock.module("./platform-stats", () => ({ ...platformStats, sendPlatformStatsSnapshot: async () => undefined }));
  const backfeedRun = await import("./backfeed-run");
  mock.module("./backfeed-run", () => ({ ...backfeedRun, runBackfeed: async () => 0 }));
  scheduler = await import("./automation");
  // The app's own functions, for a test that calls one directly.
  return scheduler;
}

// ---- The world a test starts from ----

export function startWorld(at = MONDAY) {
  resetFirestore();
  worlds.clear();
  profiles.clear();
  nextMessage = 0;
  setClock(at);
  Object.assign(linkedin, { invites: [], messages: [], withdrawn: [], calls: [], before: undefined, after: undefined, incompleteInbox: false });
  Object.assign(model, defaultModel, { calls: [] });
  Object.assign(leadFinding, { runs: [], run: async () => ({ leadsAdded: 0 }) });
  emails.length = 0;
  emailAnswers.clear();
  events.length = 0;
}

function put(collection: string, id: string, data: object) {
  seed(collection, id, { id, createdAt: iso(-DAY), updatedAt: iso(-DAY), ...data } as Document);
  return id;
}

type WorkspaceInput = Partial<Omit<Workspace, "settings">> & { settings?: Partial<WorkspaceSettings> };

export function workspace(id: string, { settings, ...rest }: WorkspaceInput = {}) {
  return put("workspaces", id, {
    ownerId: id,
    name: id,
    email: `${id}@example.com`,
    timezone: "UTC",
    billing: { status: "active", plan: "team", provider: "whop" },
    ...rest,
    settings: {
      dailyInviteLimit: 30,
      dailyMessageLimit: 60,
      firstMessageDelayMinutes: 60,
      aiFollowUpEnabled: true,
      aiFollowUpDelayMinutes: 30,
      dailyDigestEmailEnabled: false,
      dailyDigestHour: 9,
      backfeedEnabled: false,
      ...settings,
    },
  });
}

export function account(id: string, workspaceId: string, extra: Partial<LinkedInAccount> = {}) {
  return put("linkedinAccounts", id, {
    workspaceId,
    accountId: ownAccountId(id),
    displayName: id,
    status: "connected",
    ...extra,
  });
}

export const TEMPLATE_STEPS: CampaignStep[] = [
  { id: "connect", type: "connect", includeNote: false, noteTemplate: "" },
  { id: "wait", type: "wait", delayMinutes: 60 },
  { id: "first", type: "message", messageTemplate: "Hi {{firstName}}, quick question." },
  { id: "wait-again", type: "wait", delayMinutes: 2 * 24 * 60 },
  { id: "second", type: "message", messageTemplate: "Following up, {{firstName}}." },
];
// No wording of their own: the model writes the note and every message.
export const AI_STEPS: CampaignStep[] = [
  { id: "connect", type: "connect", includeNote: true, noteTemplate: "", aiNote: true },
  { id: "wait", type: "wait", delayMinutes: 60 },
  { id: "first", type: "message", messageTemplate: "" },
  { id: "wait-again", type: "wait", delayMinutes: 2 * 24 * 60 },
  { id: "second", type: "message", messageTemplate: "" },
];

export function agent(id: string, workspaceId: string, extra: Partial<Agent> = {}) {
  put("groups", `group-${id}`, { workspaceId, name: `Group ${id}`, description: "", leadCount: 0 });
  return put("agents", id, {
    workspaceId,
    name: id,
    mode: "signals",
    prompt: "Find people",
    filters: { titles: ["CEO"], industries: ["Software"], locations: ["United Kingdom"], keywords: ["sales"] },
    targetGroupId: `group-${id}`,
    targetGroupName: `Group ${id}`,
    status: "active",
    nextRunAt: iso(10 * DAY),
    runAnchorAt: iso(-5 * DAY),
    ...extra,
  });
}

export function campaign(id: string, workspaceId: string, extra: Partial<Campaign> = {}) {
  return put("campaigns", id, {
    workspaceId,
    name: id,
    groupId: `group-${id}`,
    status: "active",
    steps: TEMPLATE_STEPS,
    sendWindow: "always",
    replyHandling: "ai_until_interest",
    ...extra,
  });
}

// A lead and its row in a campaign. The row's id is `${campaign}-${lead}`.
export function lead(id: string, campaignId: string, row: Partial<CampaignEnrollment> = {}, extra: Partial<Lead> = {}) {
  const { workspaceId, groupId } = stored<Campaign>("campaigns", campaignId)!;
  if (!stored("leads", id)) {
    put("leads", id, {
      workspaceId,
      groupIds: [groupId],
      linkedInUrl: profileUrl(id),
      providerProfileId: memberId(id),
      name: `${id} Lead`,
      title: "CEO",
      company: "Acme",
      location: "London, England, United Kingdom",
      summary: "",
      fitScore: 80,
      scoreReasons: [],
      outreachStatus: "new",
      ...extra,
    });
  }
  return put("campaignEnrollments", `${campaignId}-${id}`, {
    workspaceId,
    campaignId,
    leadId: id,
    status: "queued",
    currentStepIndex: 0,
    nextActionAt: iso(),
    ...row,
  });
}

export const rowOf = (campaignId: string, leadId: string) =>
  stored<CampaignEnrollment>("campaignEnrollments", `${campaignId}-${leadId}`)!;
export const leadOf = (id: string) => stored<Lead>("leads", id)!;

export const tick = () => scheduler.runAutomationTick({ scheduled: true, dryRun: false });

// Lets the scheduler run for a while, as in production: one tick every 2 minutes.
export async function run(duration: number, onTick?: () => unknown) {
  for (const end = clock + duration; clock < end; advance(2 * MINUTE)) {
    await tick();
    await onTick?.();
  }
}
