import { afterAll, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import type { IntentSignalEvent, IntentSignalTrigger, SignalPerson } from "../intent-signals";
import { LinkedInResponseError } from "./linkedin-errors";
import type { Agent, Lead, LinkedInAccount, ProductProfile } from "./types";

mock.module("server-only", () => ({}));

const saved: Partial<Lead>[] = [];
const promoted: string[] = [];
let events: IntentSignalEvent[];
let people: SignalPerson[];
let backlog: unknown[];
// What the last run asked for.
let targeting: string;
let postDate: string;
let product: ProductProfile | null;
let known: Partial<Lead>[];
// People the database refuses to save.
let unsaved: string[];
// Live profiles that differ from what the web said.
// Company pages and searches that fail.
let broken: Record<string, Error>;
let need: number | undefined;
let live: Record<string, { profile: Partial<SignalPerson>; currentJobs: { title: string; company: string }[] } | Error>;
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
    need: { type: "score", score: need ?? (relevant ? 3 : 0) },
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
  consumeProfileViewBudget: async () => true,
  listAgents: async () => [],
  profileViewsToday: async () => 0,
  getAgent: async () => running,
  listLeads: async () => known,
  listLinkedInAccounts: async () => [],
  consumeLeadCheck: async () => true,
  loadWorkspaceLeadRejections: async () => (key: string) => rejected.has(key),
  logAutomationRun: async ({ status, message }: { status: string; message: string }) => {
    if (status === "error") errors.push(message);
  },
  markLeadSignalPromoted: async (id: string) => promoted.push(id),
  readDiscoveryBacklog: async () => ({ people: backlog, searches: {}, targeting }),
  readSignalCache: async () => null,
  writeSignalCache: async () => {},
  saveDiscoveryBacklog: async (_agent: Agent, next: { targeting: string }) => {
    targeting = next.targeting;
    return 0;
  },
  saveLeadRejections: async (_agent: Agent, keys: Map<string, string>) => {
    for (const key of keys.keys()) rejected.add(key);
  },
  updateAgentPeopleEngineCursor: async () => true,
  upsertLeadSignal: async (signal: { signalType: string }) => ({ signal: { ...signal, id: signal.signalType } }),
  upsertLead: async (_workspace: string, _group: string, lead: Partial<Lead>) => {
    if (unsaved.includes(lead.name!)) throw new Error("Unavailable");
    saved.push(lead);
    return { ...lead, id: lead.name, groupIds: ["group"] };
  },
}));
mock.module("./blacklist", () => ({ getBlockedCountryKeys: async () => ({ countries: new Set() }) }));
mock.module("./workspace-lead-history", () => ({
  releaseWorkspaceLead: async () => {},
  wasWorkspaceLeadProcessed: async () => false,
  claimWorkspaceLead: async () => async (done: boolean) => claims.push(done),
}));
mock.module("./intent-signals", () => ({
  findSignalEvents: async ({ trigger }: { trigger: string }) => {
    if (broken[trigger]) throw broken[trigger];
    return events.filter((event) => event.trigger === trigger);
  },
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
  listLinkedInPostsForProfile: async ({ identifier }: { identifier: string }) => {
    if (broken[identifier]) throw broken[identifier];
    return [
      { id: identifier, text: "Product update", url: `https://linkedin.com/posts/${identifier}`, created_at: postDate },
    ];
  },
  listLinkedInPostComments: async () => [
    { profile: person("commenter"), text: "How do you automate outbound follow-ups for a new sales team?" },
  ],
  listLinkedInPostReactions: reactions,
  normalizeLinkedInActor: (profile: SignalPerson) => profile,
  retrieveLinkedInProfileAndJobs: async ({ identifier }: { identifier: string }) => {
    viewed.push(identifier);
    if (live[identifier] instanceof Error) throw live[identifier];
    if (live[identifier]) return live[identifier];
    if (identifier === "verified") return { profile: person(identifier), currentJobs: [] };
    return identifier === "moved" ? { profile: { company: "Elsewhere" }, currentJobs: [] } : null;
  },
  retrieveLinkedInCompanyEvidence: async () => null,
  takeLinkedInSearchLimitNotice: () => false,
  takeLinkedInSearchPauseNotice: () => false,
  linkedInPeopleSearchPausedUntil: () => 0,
  linkedInSearchLimitReached: () => false,
}));
const { runPeopleEngineForAgent } = await import("./people-engine");
let running: Agent;

let change: Partial<NonNullable<Agent["signalSources"]>>;
let deadLinks: string[] | undefined;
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
      ...change,
    },
  };
  running = { ...agent, deadLinks };
  return runPeopleEngineForAgent({
    agent: running, account: { id: "account" } as LinkedInAccount, profile: product, timezone: "UTC",
  });
}

beforeEach(() => {
  setSystemTime();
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
  targeting = "";
  change = {};
  known = [];
  unsaved = [];
  live = {};
  broken = {};
  need = undefined;
  deadLinks = undefined;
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

test("a comment on a competitor's post is a signal without spelling out a need", async () => {
  // Buyers under a rival's post write "So cool!" far more often than what they
  // want to buy. Asking for that left an agent with 0 leads from 73 commenters.
  need = 0;
  await discover("competitor_engagement");
  expect(saved.map((lead) => lead.name)).toEqual(["commenter"]);
});

test("a competitor link without a page is reported until it opens or is taken off", async () => {
  const [gone, slow, fine] = ["gone", "slow", "fine"].map((name) => `https://linkedin.com/company/${name}`);
  change = { competitorUrls: [gone, slow, fine] };
  // Only LinkedIn saying there is no page is about the link.
  broken = { gone: new LinkedInResponseError(404, "No page"), slow: new Error("Timed out") };
  const first = await discover("competitor_engagement");
  expect(first.deadLinks).toEqual([gone]);
  expect(saved.map((lead) => lead.name)).toEqual(["commenter"]);
  deadLinks = [gone, "https://linkedin.com/company/taken-off"];
  broken = {};
  expect((await discover("competitor_engagement")).deadLinks).toEqual([]);
});

test("a day with a failed web search is not over yet", async () => {
  expect((await discover("funding")).finished).toBe(true);
  broken = { funding: new Error("Search is down") };
  expect((await discover("funding")).finished).toBe(false);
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

const newJob = (): IntentSignalEvent => ({
  trigger: "new_job", text: "Started a new role: Head of Sales at Acme", quote: "Happy to share that I lead sales at Acme now",
  observedAt: ago(2), url: "https://linkedin.com/posts/mover_job",
  person: { name: "mover", title: "Head of Sales", company: "Acme", linkedInUrl: "https://linkedin.com/in/mover" },
});

test("someone who announced a job is found by it before and after they change their profile", async () => {
  // Many announce first. By the old job on the profile they were turned down.
  const old = { title: "Partnerships Lead", company: "Elsewhere" };
  for (const currentJobs of [[old], [old, { title: "Head of Sales EMEA", company: "Acme Inc." }]]) {
    saved.length = 0;
    known = [];
    events = [newJob()];
    live = { mover: { profile: { ...person("mover"), title: "Partnerships Lead at Elsewhere", company: "Elsewhere" }, currentJobs } };
    await discover("new_job");
    expect(saved).toMatchObject([currentJobs.length === 1
      ? { title: "Head of Sales", company: "Acme", intent: { confidence: 60 } }
      : { title: "Head of Sales EMEA", company: "Acme Inc.", intent: { confidence: 100 } }]);
  }
});

test("a role shortened in the post is read from the headline that spells it out", async () => {
  events = [{ ...newJob(), person: { ...newJob().person!, title: "Director", headline: "Head of Sales at Acme" } }];
  live = { mover: { profile: person("mover"), currentJobs: [{ title: "Head of Sales", company: "Acme" }] } };
  await discover("new_job");
  expect(saved).toMatchObject([{ name: "mover", title: "Head of Sales" }]);
});

test("the profile's name for a new job does not lose someone who announced a fitting one", async () => {
  events = [newJob()];
  live = { mover: { profile: person("mover", "Boston"), currentJobs: [{ title: "GTM", company: "Acme" }] } };
  await discover("new_job");
  // Their word alone counts less than a job the profile confirms.
  expect(saved).toMatchObject([{ title: "Head of Sales", company: "Acme", intent: { confidence: 60 } }]);
});

test("a comment by someone who just announced a job is about the new company", async () => {
  const old = { title: "Partnerships Lead", company: "Elsewhere" };
  events = [{ ...newJob(), person: { ...newJob().person!, name: "commenter", linkedInUrl: "https://linkedin.com/in/commenter" } }];
  live = { commenter: { profile: { ...person("commenter"), title: "Partnerships Lead at Elsewhere", company: "Elsewhere" }, currentJobs: [old] } };
  await discover("new_job", "competitor_engagement");
  expect(saved).toMatchObject([{ name: "commenter", title: "Head of Sales", company: "Acme" }]);
});

test("a waiting event goes with the topic or role it came from, and only with that", async () => {
  const waiting = (signalType: "topic_post" | "hiring") => ({
    personKey: "https-linkedin-com-in-buyer",
    lead: person("buyer"),
    signals: [{ lead: person("buyer"), signalType, signalSource: "test", signalText: "Acme is hiring", signalUrl: "https://example.org/1",
      signalObservedAt: ago(1), leadReason: "Hiring", evidence: ["We will spend the funding on outbound sales."] }],
  });
  const cases: ["topic_post" | "hiring", typeof change, typeof change, typeof change][] = [
    ["topic_post", { keywords: ["inbound"] }, { hiringRoles: ["AE"] }, { keywords: ["inbound", "outbound"] }],
    ["hiring", { hiringRoles: ["AE"] }, { keywords: ["inbound"] }, { hiringRoles: ["SDR", "AE"] }],
  ];
  for (const [signalType, own, other, added] of cases) {
    await discover("topic_post", "hiring");
    for (const [edited, kept] of [[other, 1], [added, 1], [own, 0]] as const) {
      const before = targeting;
      saved.length = 0;
      rejected.clear();
      backlog = [waiting(signalType)];
      change = edited;
      await discover("topic_post", "hiring");
      expect([signalType, saved.length]).toEqual([signalType, kept]);
      targeting = before;
    }
    change = {};
    backlog = [];
  }
});

test("a new job outside the titles asked for costs no profile view", async () => {
  // The old headline still said Head of Sales.
  events = [{ ...newJob(), person: { ...newJob().person!, title: "Yoga Teacher" } }];
  await discover("new_job");
  expect(viewed).toEqual([]);
});

test("a fourth buyer gets the place of one who turned out to have left", async () => {
  events = [funding()];
  people = ["left1", "left2", "a", "b", "c", "d"].map((name) => person(name));
  const elsewhere = { profile: { company: "Elsewhere" }, currentJobs: [{ title: "Head of Sales", company: "Elsewhere" }] };
  live = { left1: elsewhere, left2: elsewhere };
  await discover("funding");
  expect(saved.map((lead) => lead.name)).toEqual(["a", "b", "c"]);
  // Nobody opens a profile there again until the company makes news later on.
  expect(viewed).not.toContain("d");
  known = saved.map((lead) => ({ ...lead, id: lead.name, groupIds: ["group"] }));
  viewed.length = 0;
  await discover("funding");
  expect(viewed).toEqual([]);
});

test("only people with a verdict use up a company's three places", async () => {
  // A save that failed, and one raise read in two papers, both took places.
  events = [funding()];
  people = ["a", "b", "c"].map((name) => person(name));
  unsaved = ["a", "b", "c"];
  await discover("funding");
  expect(saved).toEqual([]);
  unsaved = [];
  events = [funding(), { ...funding(), url: "https://other.example.org/acme" }];
  await discover("funding");
  expect(saved.map((lead) => lead.name)).toEqual(["a", "b", "c"]);
});

test("three people at one company is the limit however LinkedIn writes its name", async () => {
  for (const ad of ["1", "2"]) {
    events = [{ ...funding(), trigger: "hiring", text: "Acme is hiring: SDR", url: `https://jobs.example.org/${ad}` }];
    people = ["a", "b", "c"].map((name) => person(name + ad));
    live = Object.fromEntries(people.map(({ name }) => [name, {
      profile: { ...person(name), company: "Acme Robotics" }, currentJobs: [{ title: "Head of Sales", company: "Acme Robotics" }],
    }]));
    await discover("hiring");
    known = saved.map((lead) => ({ ...lead, id: lead.name, groupIds: ["group"], sourceAgentId: "agent" }));
  }
  expect(saved.map((lead) => lead.company)).toEqual(["Acme Robotics", "Acme Robotics", "Acme Robotics"]);
});

test("someone with two jobs works at the company in the news when either one is there", async () => {
  // A profile shows one company. The other job is as real.
  events = [funding()];
  people = [person("both")];
  live = { both: {
    profile: { ...person("both"), title: "Advisor and builder", company: "Side Project" },
    currentJobs: [{ title: "Advisor", company: "Side Project" }, { title: "Head of Sales", company: "Acme" }],
  } };
  await discover("funding");
  expect(saved).toMatchObject([{ name: "both", title: "Head of Sales", company: "Acme" }]);

  // A comment on a rival's post is one more reason, not one less.
  people = [person("commenter")];
  live = { commenter: {
    profile: { ...person("commenter"), title: "Advisor and builder", company: "Side Project" },
    currentJobs: [{ title: "Advisor", company: "Side Project" }, { title: "Head of Sales", company: "Acme" }],
  } };
  await discover("funding", "competitor_engagement");
  expect(saved[1]).toMatchObject({ name: "commenter", title: "Head of Sales", company: "Acme" });
});

test("the profile's title for a new job counts more than the headline over the post", async () => {
  events = [{ ...newJob(), text: "Started a new role: VP at Acme", person: { ...newJob().person!, title: "VP", headline: "Head of Sales at Acme" } }];
  live = { mover: { profile: { ...person("mover"), title: "VP Engineering at Acme" }, currentJobs: [{ title: "VP Engineering", company: "Acme" }] } };
  await discover("new_job");
  expect(saved).toEqual([]);
});

test("someone promoted inside their company is found before they change their profile", async () => {
  // The old job at the same company looked like the answer, and turned them down for good.
  events = [newJob()];
  live = { mover: { profile: { ...person("mover"), title: "Customer Support Manager at Acme" }, currentJobs: [{ title: "Customer Support Manager", company: "Acme" }] } };
  await discover("new_job");
  expect(saved).toMatchObject([{ title: "Head of Sales", company: "Acme" }]);
  // A post without a role leaves only the headline, which is the old job.
  saved.length = 0;
  known = [];
  events = [{ ...newJob(), text: "Started a new role at Acme", person: { ...newJob().person!, title: "Head of Sales at Elsewhere" } }];
  await discover("new_job");
  expect(saved).toEqual([]);
});

test("someone whose profile lists only past jobs does not work at the company in the news", async () => {
  events = [funding()];
  people = [person("left")];
  live = { left: {
    profile: { ...person("left"), company: "", profileContext: { experience: ["Head of Sales at Acme"] } } as Partial<Lead>,
    currentJobs: [],
  } };
  await discover("funding");
  expect(saved).toEqual([]);
});

test("three people turned down over one event end it, until the company makes news again", async () => {
  // A colleague would be judged on the same news. Each cost a view, every day.
  product = { useCases: ["Track stock"] } as ProductProfile;
  const hiring = (url: string): IntentSignalEvent => ({ ...funding(), trigger: "hiring", text: "Acme is hiring SDRs", url });
  events = [hiring("https://jobs.example.org/1")];
  people = ["a", "b", "c", "d"].map((name) => person(name));
  live = Object.fromEntries(people.map(({ name }) => [name, { profile: person(name), currentJobs: [] }]));
  await discover("hiring");
  expect(viewed).toEqual(["a", "b", "c"]);
  viewed.length = 0;
  await discover("hiring");
  expect(viewed).toEqual([]);
  events = [hiring("https://jobs.example.org/2")];
  await discover("hiring");
  expect(viewed).toHaveLength(3);
});

test("a company with three people in one agent still has a place in another", async () => {
  known = ["x", "y", "z"].map((name) => ({
    ...person(name), id: name, groupIds: ["other"], sourceAgentId: "other", signalType: "funding" as const, signalObservedAt: ago(1),
  }));
  events = [funding()];
  people = [person("a")];
  await discover("funding");
  expect(saved.map((lead) => lead.name)).toEqual(["a"]);
});

test("a slogan over a post does not hide the job the news gives the same person", async () => {
  events = [
    { trigger: "topic_post", text: "Posted about outbound", quote: "Outbound still works when you do the research",
      observedAt: ago(1), url: "https://linkedin.com/posts/buyer_topic", person: { ...person("buyer"), title: "Helping teams win" } },
    funding(),
  ];
  people = [person("buyer")];
  await discover("topic_post", "funding");
  expect(saved).toMatchObject([{ name: "buyer", title: "Head of Sales" }]);
});

test("one raise in two papers opens a profile once", async () => {
  events = [funding()];
  people = [person("moved")];
  await discover("funding");
  events = [{ ...funding(), url: "https://other.example.org/acme-raises", company: { ...funding().company!, name: "Acme Inc." } }];
  await discover("funding");
  expect(viewed).toEqual(["moved"]);
});

test("one raise in the papers of two months opens a profile once", async () => {
  setSystemTime(new Date("2027-02-03T10:00:00Z"));
  people = [person("moved")];
  for (const [observedAt, url] of [["2027-01-31T08:00:00.000Z", "https://a.example.org"], ["2027-02-01T08:00:00.000Z", "https://b.example.org"]]) {
    events = [{ ...funding(), observedAt, url }];
    await discover("funding");
  }
  expect(viewed).toEqual(["moved"]);
});

test("a person who is no longer on LinkedIn is not a lead and is not looked for again", async () => {
  // The web index had an address that opens nobody. With a place next to it the
  // person was saved, and could never be invited.
  events = [funding()];
  people = [person("deleted")];
  live = { deleted: new LinkedInResponseError(404, "Not found", '{"type":"errors/invalid_recipient"}') };
  await discover("funding");
  await discover("funding");
  expect(viewed).toEqual(["deleted"]);
  expect(saved).toEqual([]);
});

test("changing the agent opens the people it turned down once more, not on every run", async () => {
  events = [{ ...funding(), trigger: "hiring", text: "Acme is hiring SDRs" }];
  people = [person("verified")];
  product = { useCases: ["Track stock"] } as ProductProfile;
  await discover("hiring");
  const verdicts = new Set(rejected);
  // What an edited description does: every view key is new, the verdict stays.
  for (const key of verdicts) if (rejected.has(key) && key.includes("Sales leaders in software")) rejected.delete(key);
  viewed.length = 0;
  await discover("hiring");
  await discover("hiring");
  expect(viewed).toEqual(["verified"]);
});
