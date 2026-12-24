import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import type { IntentSignalEvent, IntentSignalTrigger, SignalPerson } from "../intent-signals";
import type { Agent, Lead, LinkedInAccount, ProductProfile } from "./types";

mock.module("server-only", () => ({}));

const saved: Partial<Lead>[] = [];
const promoted: string[] = [];
let events: IntentSignalEvent[];
let people: SignalPerson[];
let backlog: unknown[];
let postDate: string;
let product: ProductProfile | null;
const rejected = new Set<string>();
const claims: boolean[] = [];
const viewed: string[] = [];
const companyLookups = mock(async () => people);
const reactions = mock(async ({ postId }: { postId: string }) => [{ profile: person(postId) }]);
const errors: string[] = [];
const originalFetch = globalThis.fetch;
const originalKey = process.env.TYPESAFE_API_KEY;
process.env.TYPESAFE_API_KEY = "test";
// Hold ICP fit fixed. Only a workspace that automates outreach should
// qualify an event about building a sales pipeline.
globalThis.fetch = (async (_url, init) => {
  const { state, questions } = JSON.parse(String(init?.body));
  const relevant = state.sender_product.useCases.includes("Automate outreach");
  return Response.json({ answers: {
    fit: { type: "score", score: 4 },
    need: { type: "score", score: relevant ? 3 : 0 },
    authority: { type: "score", score: 3 },
    ...(questions.proof ? { proof: { type: "choice", choice: "s1" } } : {}),
  } });
}) as typeof fetch;
afterAll(() => {
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.TYPESAFE_API_KEY;
  else process.env.TYPESAFE_API_KEY = originalKey;
});
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const person = (name: string, location = "Boston") => ({
  name, location, title: "Head of Sales", company: "Acme", linkedInUrl: `https://linkedin.com/in/${name}`,
});
const funding = (): IntentSignalEvent => ({
  trigger: "funding", text: "Acme raised $5M", quote: "", observedAt: ago(1),
  evidence: ["We will spend the funding on outbound sales."],
  url: "https://news.example.org/acme", company: { name: "Acme", website: "", description: "" },
});

mock.module("./data", () => ({
  listLeads: async () => [],
  listLinkedInAccounts: async () => [],
  consumeDailyQuota: async () => true,
  loadWorkspaceLeadRejections: async () => (key: string) => rejected.has(key),
  logAutomationRun: async ({ status, message }: { status: string; message: string }) => {
    if (status === "error") errors.push(message);
  },
  markLeadSignalPromoted: async (id: string) => promoted.push(id),
  saveDiscoveryBacklog: async () => 0,
  saveLeadRejections: async (_agent: Agent, keys: Map<string, string>) => {
    for (const key of keys.keys()) rejected.add(key);
  },
  takeDiscoveryBacklog: async () => backlog,
  updateAgentPeopleEngineCursor: async () => true,
  upsertLeadSignal: async (signal: { signalType: string }) => ({ signal: { ...signal, id: signal.signalType } }),
  upsertLead: async (_workspace: string, _group: string, lead: Partial<Lead>) => {
    saved.push(lead);
    return { ...lead, id: lead.name };
  },
}));
mock.module("./blacklist", () => ({ getBlockedCountryKeys: async () => ({ countries: new Set() }) }));
mock.module("./workspace-lead-history", () => ({
  wasWorkspaceLeadProcessed: async () => false,
  claimWorkspaceLead: async () => async (done: boolean) => claims.push(done),
}));
mock.module("./intent-signals", () => ({
  findSignalEvents: async ({ trigger }: { trigger: string }) => events.filter((event) => event.trigger === trigger),
  findSignalCompanyPeople: companyLookups,
}));
mock.module("./linkedin", () => ({
  getLinkedInPostCreatedAt: () => postDate,
  getLinkedInPostCreatedAtRaw: () => postDate,
  getLinkedInPostId: (post: { id: string }) => post.id,
  getLinkedInPostText: () => "Product update",
  getLinkedInPostUrl: (post: { url: string }) => post.url,
  profileSearchKeys: () => [],
  searchLinkedInEmployeesAtCompany: async () => [],
  searchLinkedInPosts: async () => [],
  searchLinkedInProfiles: async () => [],
  searchLinkedInProfilesAtCompanies: async () => [],
  retrieveOwnLinkedInProfile: async () => ({ publicIdentifier: "sender", location: "Boston" }),
  listLinkedInPostsForProfile: async ({ identifier }: { identifier: string }) => [
    { id: identifier, text: "Product update", url: `https://linkedin.com/posts/${identifier}`, created_at: postDate },
  ],
  listLinkedInPostComments: async () => [
    { profile: person("commenter"), text: "How do you automate outbound follow-ups for a new sales team?" },
  ],
  listLinkedInPostReactions: reactions,
  normalizeLinkedInActor: (profile: SignalPerson) => profile,
  retrieveLinkedInProfile: async ({ identifier }: { identifier: string }) => {
    viewed.push(identifier);
    if (identifier === "verified") return person(identifier);
    return identifier === "moved" ? { company: "Elsewhere" } : null;
  },
  retrieveLinkedInCompanyEvidence: async () => null,
  takeLinkedInSearchLimitNotice: () => false,
}));
const { runPeopleEngineForAgent } = await import("./people-engine");

async function discover(...triggers: IntentSignalTrigger[]) {
  const agent: Agent = {
    id: "agent", workspaceId: "ws", mode: "signals", targetGroupId: "group",
    name: "Test", targetGroupName: "Test", status: "active",
    createdAt: ago(1), updatedAt: ago(1), nextRunAt: ago(0),
    prompt: "Sales leaders in software",
    filters: { titles: ["Head of Sales"], locations: ["United States"], industries: ["Software"], keywords: ["sales"] },
    signalSources: {
      triggers, hiringRoles: ["SDR"], keywords: ["outbound"], founderUrls: [],
      competitorUrls: triggers.includes("competitor_engagement") ? ["https://linkedin.com/company/rival"] : [],
    },
  };
  await runPeopleEngineForAgent({
    agent, account: { id: "account" } as LinkedInAccount, profile: product, timezone: "UTC",
  });
}

beforeEach(() => {
  product = { useCases: ["Automate outreach"] } as ProductProfile;
  claims.length = 0;
  viewed.length = 0;
  companyLookups.mockClear();
  reactions.mockClear();
  errors.length = 0;
  rejected.clear();
  events = [];
  people = [];
  backlog = [];
  saved.length = 0;
  promoted.length = 0;
  postDate = ago(1);
});

test("a like on our own post cannot fill an empty funding search", async () => {
  await discover("funding");
  expect(saved).toEqual([]);
});

test("only buyers who could qualify should use a company's three places", async () => {
  events = [funding()];
  people = [...["a", "b", "c"].map((name) => person(name, "Paris")), person("buyer")];
  await discover("funding");
  expect(saved.map((lead) => lead.name)).toEqual(["buyer"]);
  expect(saved[0]).toMatchObject({ signalType: "funding", signalUrl: events[0].url, signalObservedAt: events[0].observedAt });
});

test("one company lookup failure is reported without losing the rest of the search", async () => {
  events = [
    { ...funding(), company: { name: "Other", website: "", description: "" }, url: "https://news.example.org/other" },
    funding(),
  ];
  companyLookups.mockRejectedValueOnce(new Error("Search timed out"));
  people = [person("buyer")];
  await discover("funding");
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain("Search timed out");
  expect(saved.map((lead) => lead.name)).toEqual(["buyer"]);
});

test("a live change of employer invalidates the previous company's hiring signal", async () => {
  events = [{ ...funding(), trigger: "hiring", text: "Acme is hiring SDRs" }];
  people = [person("moved"), person("current")];
  await discover("hiring");
  expect(saved.map((lead) => lead.name)).toEqual(["current"]);
});

test("after a move only the person's own recent post can still justify outreach", async () => {
  const post = {
    trigger: "topic_post" as const, text: "Posted about outbound", quote: "I run outbound",
    observedAt: ago(2), url: "https://linkedin.com/posts/moved_outbound", person: person("moved"),
  };
  events = [funding(), post, { ...post, observedAt: ago(8), person: person("stale") }];
  people = [person("moved")];
  await discover("funding", "topic_post");
  expect(saved.map((lead) => lead.signalType)).toEqual(["topic_post"]);
  expect(promoted).toEqual(["topic_post"]);
});

test("expired and deselected events cannot slip through on a refill", async () => {
  events = [{ ...funding(), observedAt: ago(16) }];
  people = [person("expired")];
  const lead = person("prior");
  backlog = [{ lead, personKey: "prior", signals: [{
    lead, signalType: "hiring", signalSource: "job post", signalObservedAt: ago(1), signalUrl: "https://jobs.example.org",
  }] }];
  await discover("funding");
  expect(saved).toEqual([]);
});

test("only a dated substantive comment qualifies, never the bare like on the same post", async () => {
  for (postDate of [ago(120), "", ago(-2), ago(1)]) await discover("competitor_engagement");
  expect(saved.map((lead) => lead.name)).toEqual(["commenter"]);
  expect(viewed).not.toContain("rival");
  // A failure reading likes must not cost us comments we already have.
  expect(reactions).not.toHaveBeenCalled();
});

test("a company headline without source evidence spends no profile views", async () => {
  events = [{ ...funding(), evidence: [] }];
  people = [person("buyer")];
  await discover("funding");
  expect(companyLookups).not.toHaveBeenCalled();
  expect(viewed).toEqual([]);
  expect(saved).toEqual([]);
});

test("the search subject cannot stand in for the author's missing words", async () => {
  events = [{ trigger: "topic_post", text: "Posted about outbound", quote: "",
    observedAt: ago(1), url: "https://linkedin.com/posts/buyer_topic", person: person("buyer") }];
  await discover("topic_post");
  expect(viewed).toEqual([]);
  expect(saved).toEqual([]);
});

test("a competing executive claim needs a live title and employer", async () => {
  events = [funding()];
  people = ["unchecked", "verified"].map((name) => ({ ...person(name), title: "Head of Sales, CRO" }));
  await discover("funding");
  expect(saved.map((lead) => lead.name)).toEqual(["verified"]);
  expect(saved[0].intent?.confidence).toBe(100);
});

test("a company name and a perfect title match cannot substitute for a product", async () => {
  product = { companyName: "Sender" } as ProductProfile;
  await expect(discover("funding")).rejects.toThrow("Describe your product");
  expect(claims).toEqual([]);
});

test("a weak event is remembered only for the same product and evidence", async () => {
  events = [{ ...funding(), trigger: "hiring", text: "Acme is hiring SDRs" }];
  people = [person("buyer")];
  product = { useCases: ["Track stock"] } as ProductProfile;
  await discover("hiring");
  await discover("hiring");
  expect(saved).toEqual([]);
  expect(claims).toEqual([false]);
  events[0].evidence = ["We are adding sales reps to automate follow-ups."];
  await discover("hiring");
  expect(claims).toEqual([false, false]);
  product.useCases = ["Automate outreach"];
  await discover("hiring");
  expect(claims).toEqual([false, false, true]);
  expect(saved[0].intent?.evidence).toBe(events[0].evidence[0]);
});

test("a turned-down person costs one profile view per event, not one per run", async () => {
  // A LinkedIn account gets 75 views a day, shared by every agent on it.
  const hiring = { ...funding(), trigger: "hiring" as const, text: "Acme is hiring SDRs" };
  events = [hiring];
  product = { useCases: ["Track stock"] } as ProductProfile;
  for (const name of ["verified", "moved"]) {
    viewed.length = 0;
    people = [person(name)];
    await discover("hiring");
    // The model may quote the same ad differently tomorrow. It is still the same ad.
    events = [{ ...hiring, evidence: ["Own outbound for the region."] }];
    await discover("hiring");
    expect(viewed).toEqual([name]);
  }
  events = [{ ...hiring, url: "https://jobs.example.org/2" }];
  people = [person("verified")];
  viewed.length = 0;
  await discover("hiring");
  expect(viewed).toEqual(["verified"]);
});

test("only the event behind the selected passage gets attributed and promoted", async () => {
  events = [funding(), { ...funding(), trigger: "hiring", text: "Acme is hiring SDRs",
    url: "https://example.org/role", evidence: ["We need help with outbound sales."] }];
  people = [person("buyer")];
  await discover("funding", "hiring");
  expect(saved[0].intent?.evidence).toBe(events[1].evidence?.[0]);
  expect(saved[0].signalUrl).toBe(events[1].url);
  expect(promoted).toEqual(["hiring"]);
});

test("a recent job announcement is the author's own LinkedIn activity", async () => {
  events = [{ trigger: "new_job", text: "Started a new role", quote: "I joined Acme",
    observedAt: ago(2), url: "https://linkedin.com/posts/buyer_job", person: person("buyer") }];
  await discover("new_job");
  expect(saved.map((lead) => lead.linkedinActivitySource)).toEqual(["post"]);
});
