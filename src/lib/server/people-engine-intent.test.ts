import { beforeEach, expect, mock, test } from "bun:test";
import type { IntentSignalEvent, IntentSignalTrigger, SignalPerson } from "../intent-signals";
import type { Agent, Lead, LinkedInAccount } from "./types";

mock.module("server-only", () => ({}));

const saved: Partial<Lead>[] = [];
const promoted: string[] = [];
let events: IntentSignalEvent[];
let people: SignalPerson[];
let backlog: unknown[];
let postDate: string;
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const person = (name: string, location = "Boston") => ({
  name, location, title: "Head of Sales", company: "Acme", linkedInUrl: `https://linkedin.com/in/${name}`,
});
const funding = (): IntentSignalEvent => ({
  trigger: "funding", text: "Acme raised $5M", quote: "", observedAt: ago(1),
  url: "https://news.example.org/acme", company: { name: "Acme", website: "", description: "" },
});

mock.module("./data", () => ({
  listLeads: async () => [],
  listLinkedInAccounts: async () => [],
  loadWorkspaceLeadRejections: async () => () => false,
  logAutomationRun: async () => {},
  markLeadSignalPromoted: async (id: string) => promoted.push(id),
  saveDiscoveryBacklog: async () => 0,
  saveLeadRejections: async () => {},
  takeDiscoveryBacklog: async () => backlog,
  updateAgentPeopleEngineCursor: async () => true,
  upsertLeadSignal: async (signal: { signalType: string }) => ({ signal: { ...signal, id: signal.signalType } }),
  upsertLead: async (_workspace: string, _group: string, lead: Partial<Lead>) => {
    saved.push(lead);
    return { ...lead, id: lead.name };
  },
}));
mock.module("./blacklist", () => ({ getBlockedCountryKeys: async () => ({ countries: new Set() }) }));
mock.module("./workspace-lead-history", () => ({ wasWorkspaceLeadProcessed: async () => false }));
mock.module("./lead-qualification", () => ({
  LeadFilterCapReached: class extends Error {},
  scoreLeadForProduct: async () => ({ fitScore: 90, scoreReasons: [] }),
}));
mock.module("./intent-signals", () => ({
  findSignalEvents: async ({ trigger }: { trigger: string }) => events.filter((event) => event.trigger === trigger),
  findSignalCompanyPeople: async () => people,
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
  listLinkedInPostComments: async () => [],
  listLinkedInPostReactions: async ({ postId }: { postId: string }) => [{ profile: person(postId) }],
  normalizeLinkedInActor: (profile: SignalPerson) => profile,
  retrieveLinkedInProfile: async ({ identifier }: { identifier: string }) =>
    identifier === "moved" ? { company: "Elsewhere" } : null,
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
    agent, account: { id: "account" } as LinkedInAccount, profile: null, timezone: "UTC",
  });
}

beforeEach(() => {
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

test("competitor likes need dated evidence from the chosen page", async () => {
  for (postDate of [ago(120), "", ago(-2), ago(1)]) await discover("competitor_engagement");
  expect(saved.map((lead) => lead.name)).toEqual(["rival"]);
});

test("a recent job announcement is the author's own LinkedIn activity", async () => {
  events = [{ trigger: "new_job", text: "Started a new role", quote: "I joined Acme",
    observedAt: ago(2), url: "https://linkedin.com/posts/buyer_job", person: person("buyer") }];
  await discover("new_job");
  expect(saved.map((lead) => lead.linkedinActivitySource)).toEqual(["post"]);
});
