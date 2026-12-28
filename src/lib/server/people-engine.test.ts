import { beforeEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { LinkedInResponseError } from "./linkedin-errors";
import type { Agent, Lead, LinkedInAccount, ProductProfile } from "./types";

mock.module("server-only", () => ({}));

type Person = { name: string; title: string; company: string; location: string; linkedInUrl: string };
type Backlog = { people: Array<{ personKey: string }>; searches: Record<string, { until: number }>; targeting: string };
type Opened = { profile: Partial<Person>; currentJobs: Array<{ title: string; company: string }> };
type Post = { id: string; text: string; author?: Partial<Person>; created_at: string };

const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
const person = (name: string, extra: Partial<Person> = {}): Person => ({
  name, title: "Head of Sales", company: "Acme", location: "Boston, United States",
  linkedInUrl: `https://www.linkedin.com/in/${name}`, ...extra,
});
const refused = () => new LinkedInResponseError(429, "Too many requests");

// One workspace, kept between runs the way the database keeps it.
let stored: Agent | null;
let leads: Lead[];
let backlog: Backlog;
let blocked: Set<string>;
let rejected: Set<string>;
let processed: Set<string>;
let logs: Array<{ status: string; message: string }>;
let saved: Partial<Lead>[];
let released: string[];

// What LinkedIn answers.
let shows: (query: string) => { people?: Person[]; shown?: number; ended?: boolean };
let opens: (name: string) => Opened | null;
let posts: Record<string, Post[] | Error>;
let comments: Record<string, Array<{ profile: Person; text: string; createdAt?: string }> | Error>;
let staff: Person[] | Error;
let found: Post[];
let pausedUntil: number;
let limited: boolean;
let accounts: Partial<LinkedInAccount>[];
// What was put away for the next run besides people.
let storedStaff: unknown[];

// Everything the run asked LinkedIn for, in order.
let asked: string[];
let judged: Array<{ lead: Partial<Lead>; agent: Agent; part?: number }>;
let verdict: (lead: Partial<Lead>) => object;
let save: (lead: Partial<Lead>) => void;

class LeadFilterCapReached extends Error {}
const wanted = () => ({ fitScore: 90, scoreReasons: [], summary: "", questionKey: "q" });

mock.module("./data", () => ({
  consumeProfileViewBudget: async () => true,
  listAgents: async () => [],
  profileViewsToday: async () => 0,
  getAgent: async () => stored,
  listLeads: async () => leads,
  listLinkedInAccounts: async () => accounts,
  loadWorkspaceLeadRejections: async () => (key: string) => rejected.has(key),
  logAutomationRun: async (entry: { status: string; message: string }) => { logs.push(entry); },
  markLeadSignalPromoted: async () => {},
  readDiscoveryBacklog: async () => structuredClone(backlog),
  saveDiscoveryBacklog: async (_agent: Agent, next: Backlog) => {
    backlog = structuredClone(next);
    return next.people.length;
  },
  readSignalCache: async () => null,
  writeSignalCache: async (_key: string, value: unknown) => { storedStaff.push(value); },
  saveLeadRejections: async (_agent: Agent, keys: Map<string, string>) => {
    for (const key of keys.keys()) rejected.add(key);
  },
  updateAgentPeopleEngineCursor: async () => true,
  upsertLeadSignal: async (signal: object) => ({ signal: { ...signal, id: "signal" } }),
  upsertLead: async (_workspace: string, group: string, lead: Partial<Lead>) => {
    save(lead);
    const row = { ...lead, id: lead.name, groupIds: [group] } as Lead;
    leads.push(row);
    saved.push(lead);
    return row;
  },
}));
mock.module("./blacklist", () => ({ getBlockedCountryKeys: async () => ({ countries: blocked }) }));
mock.module("./workspace-lead-history", () => ({
  wasWorkspaceLeadProcessed: async (_workspace: string, lead: Partial<Lead>) => processed.has(lead.name || ""),
  releaseWorkspaceLead: async (_workspace: string, lead: Partial<Lead>) => { released.push(lead.name || ""); },
}));
mock.module("./lead-qualification", () => ({
  LeadFilterCapReached,
  scoreLeadForProduct: async (lead: Partial<Lead>, _profile: unknown, agent: Agent, _timezone: unknown, _signals: unknown, part?: number) => {
    judged.push({ lead, agent, part });
    return verdict(lead);
  },
}));
mock.module("./intent-signals", () => ({ findSignalEvents: async () => [], findSignalCompanyPeople: async () => [] }));
mock.module("./linkedin", () => ({
  getLinkedInPostCreatedAt: (post: Post) => post.created_at,
  getLinkedInPostCreatedAtRaw: (post: Post) => post.created_at,
  getLinkedInPostId: (post: Post) => post.id,
  getLinkedInPostText: (post: Post) => post.text,
  getLinkedInPostUrl: (post: Post) => `https://www.linkedin.com/posts/${post.id}`,
  linkedInPeopleSearchPausedUntil: (accountId: string) => accountId === "colleague" ? 0 : pausedUntil,
  linkedInSearchLimitReached: () => limited,
  listLinkedInPostComments: async ({ postId }: { postId: string }) => {
    asked.push(`comments ${postId}`);
    const found = comments[postId] || [];
    if (found instanceof Error) throw found;
    return found;
  },
  listLinkedInPostReactions: async () => [],
  listLinkedInPostsForProfile: async ({ identifier }: { identifier: string }) => {
    asked.push(`posts ${identifier}`);
    const found = posts[identifier] || [];
    if (found instanceof Error) throw found;
    return found;
  },
  normalizeLinkedInActor: (profile?: Person) => profile || null,
  profileSearchKeys: (profile: { publicIdentifier?: string; linkedInUrl?: string }) =>
    [profile.publicIdentifier || profile.linkedInUrl?.split("/").pop() || ""].filter(Boolean),
  retrieveLinkedInCompanyEvidence: async ({ companyName }: { companyName: string }) => {
    asked.push(`company ${companyName}`);
    return null;
  },
  // "me" never says where the account is.
  retrieveOwnLinkedInProfile: async () => ({ publicIdentifier: "sender", location: "" }),
  retrieveLinkedInProfileAndJobs: async ({ identifier }: { identifier: string }) => {
    asked.push(`view ${identifier}`);
    return opens(identifier);
  },
  searchLinkedInEmployeesAtCompany: async () => {
    if (staff instanceof Error) throw staff;
    return staff;
  },
  searchLinkedInPosts: async ({ keywords }: { keywords: string }) => {
    asked.push(`post search ${keywords}`);
    return found;
  },
  searchLinkedInProfiles: async (input: {
    criteria: { titles: string[]; keywords: string[]; locations: string[] };
    outcome: { shown: number; ended: boolean };
  }) => {
    const { titles, keywords, locations } = input.criteria;
    const query = [...titles, ...keywords, ...locations.map((place) => `in ${place}`)].join(" ");
    asked.push(`search ${query}`);
    const { people = [], shown = people.length, ended = false } = shows(query);
    input.outcome.shown += shown;
    input.outcome.ended ||= ended;
    return people;
  },
  searchLinkedInProfilesAtCompanies: async () => [],
  takeLinkedInSearchLimitNotice: () => false,
  takeLinkedInSearchPauseNotice: () => false,
}));
const { runPeopleEngineForAgent } = await import("./people-engine");

const regular = (): Agent => ({
  id: "agent", workspaceId: "ws", mode: "filters", name: "Test", status: "active",
  targetGroupId: "group", targetGroupName: "Test", createdAt: ago(1), updatedAt: ago(1), nextRunAt: ago(0),
  prompt: "Sales leaders",
  filters: { titles: ["Head of Sales"], locations: ["United States"], industries: ["Software"], keywords: ["outbound"] },
});
const steal = (): Agent => ({
  ...regular(), mode: "steal_customers", prompt: "Buyers of the old product",
  filters: { titles: [], locations: [], industries: [], keywords: ["old product"] },
  signalSources: { competitorUrls: ["https://www.linkedin.com/company/rival"], founderUrls: [], keywords: [] },
});
const views = () => asked.filter((call) => call.startsWith("view ")).map((call) => call.slice(5));
const names = (people = saved) => people.map((lead) => lead.name);
const waitingNames = () => backlog.people.map(({ personKey }) => personKey.split("-in-").pop());

async function run(agent: Agent, input: { attempt?: number; target?: number; profile?: ProductProfile; part?: number } = {}) {
  stored = agent;
  asked = [];
  return runPeopleEngineForAgent({
    agent, account: { id: "account", accountId: "account" } as LinkedInAccount, profile: input.profile || null,
    timezone: "UTC", locationSlot: input.attempt ?? 1, initialLeadTarget: input.target,
    leadFilterPart: input.part,
  });
}

beforeEach(() => {
  setSystemTime();
  leads = [];
  backlog = { people: [], searches: {}, targeting: "" };
  blocked = new Set();
  rejected = new Set();
  processed = new Set();
  logs = [];
  saved = [];
  released = [];
  judged = [];
  shows = () => ({});
  opens = (name) => ({ profile: person(name), currentJobs: [] });
  posts = {};
  comments = {};
  staff = [];
  found = [];
  storedStaff = [];
  pausedUntil = 0;
  limited = false;
  accounts = [{ id: "account", accountId: "account", displayName: "Sender" }];
  verdict = wanted;
  save = () => {};
});

// ---------------------------------------------------------------- people kept

test("people found before time ran out are judged by the next run, not lost", async () => {
  // LinkedIn does not show them again for weeks, because the search goes on
  // from the next page.
  shows = () => ({ people: ["a", "b", "c", "d"].map((name) => person(name)) });
  opens = (name) => {
    setSystemTime(Date.now() + 6 * 60_000);
    return { profile: person(name), currentJobs: [] };
  };
  const first = await run(regular());
  expect(first.timeBudgetExpired).toBe(true);
  expect(names()).toEqual(["a", "b", "c"]);
  expect(waitingNames()).toEqual(["d"]);

  shows = () => ({});
  await run(regular());
  expect(names()).toEqual(["a", "b", "c", "d"]);
  expect(backlog.people).toEqual([]);
});

test("a day whose lead filters are spent keeps everyone it found", async () => {
  shows = () => ({ people: ["a", "b", "c"].map((name) => person(name)) });
  verdict = (lead) => {
    if (lead.name !== "a") throw new LeadFilterCapReached();
    return wanted();
  };
  expect((await run(regular())).filterCapReached).toBe(true);
  expect(names()).toEqual(["a"]);
  expect(waitingNames()).toEqual(["b", "c"]);
});

test("a run spends no more than its agent's part of the day's lead filters", async () => {
  shows = () => ({ people: ["a", "b"].map((name) => person(name)) });
  await run(regular(), { part: 10 });
  expect(judged.map(({ part }) => part)).toEqual([10, 10]);
});

test("an outage of lead scoring turns nobody down and ends the run", async () => {
  shows = () => ({ people: ["a", "b", "c", "d", "e"].map((name) => person(name)) });
  verdict = () => ({ fitScore: 40, scoreReasons: [], summary: "", unscored: "unavailable" });
  expect((await run(regular())).searchProblem).toBe("scoring");
  // Every further person would have cost a profile view for nothing.
  expect(views()).toEqual(["a", "b", "c"]);
  expect(rejected.size).toBe(0);
  expect(waitingNames().sort()).toEqual(["a", "b", "c", "d", "e"]);
  expect(logs.filter((entry) => entry.status === "error").map((entry) => entry.message)).toEqual([
    expect.stringContaining("Lead scoring"),
  ]);

  shows = () => ({});
  verdict = wanted;
  expect((await run(regular())).searchProblem).not.toBe("scoring");
  expect(names().sort()).toEqual(["a", "b", "c", "d", "e"]);
});

test("an outage of days loses nobody and does not try the same few first every time", async () => {
  shows = () => ({ people: ["a", "b", "c", "d"].map((name) => person(name)) });
  verdict = () => ({ fitScore: 40, scoreReasons: [], summary: "", unscored: "unavailable" });
  await run(regular());
  expect(views()).toEqual(["a", "b", "c"]);
  shows = () => ({});
  await run(regular());
  expect(views()[0]).toBe("d");
  for (let runs = 0; runs < 3; runs += 1) await run(regular());
  expect(waitingNames().sort()).toEqual(["a", "b", "c", "d"]);
});

test("someone who fails three runs in a row does not come back for ever", async () => {
  shows = () => ({ people: [person("a")] });
  save = () => { throw new Error("INVALID_ARGUMENT"); };
  for (const waiting of [["a"], ["a"], []]) {
    await run(regular());
    expect(waitingNames()).toEqual(waiting);
    shows = () => ({});
  }
});

test("a lead that could not be saved is given back, so the workspace can still get them", async () => {
  shows = () => ({ people: [person("a")] });
  save = () => { throw new Error("Unavailable"); };
  expect((await run(regular())).leadsAdded).toBe(0);
  // Scoring had marked them as done for the whole workspace.
  expect(released).toEqual(["a"]);
  save = () => {};
  shows = () => ({});
  expect((await run(regular())).leadsAdded).toBe(1);
});

test("when LinkedIn refuses the account people wait instead of being judged on a search card", async () => {
  shows = () => ({ people: ["a", "b", "c"].map((name) => person(name)) });
  opens = () => { throw refused(); };
  await run(regular());
  expect(views()).toEqual(["a"]);
  expect(judged).toEqual([]);
  expect(waitingNames()).toEqual(["a", "b", "c"]);
});

test("a used-up daily view allowance still lets a regular agent judge the search card", async () => {
  shows = () => ({ people: [person("a")] });
  opens = () => null;
  await run(regular());
  expect(names()).toEqual(["a"]);
});

test("a commenter whose profile nobody could open waits, instead of being out of region", async () => {
  // A comment does not say where someone lives, and on most days the account's
  // profile views are used up before the last person's turn.
  posts = { sender: [post("own")] };
  comments = { own: [{ profile: person("buyer", { location: "" }), text: question }] };
  opens = () => null;
  for (let day = 0; day < 4; day += 1) {
    expect((await run(regular(), { attempt: 0 })).outOfRegionCandidates).toBe(0);
    expect(waitingNames()).toEqual(["buyer"]);
    comments = {};
  }
  opens = (name) => ({ profile: person(name), currentJobs: [] });
  await run(regular());
  expect(names()).toEqual(["buyer"]);
});

// ---------------------------------------------------------------- when to search

test("someone with no job on the card waits until a profile can be opened", async () => {
  // Judged on a name alone they were turned down for good.
  shows = () => ({ people: [person("a", { title: "" })] });
  opens = () => null;
  await run(regular());
  expect(judged).toEqual([]);
  expect(waitingNames()).toEqual(["a"]);
  shows = () => ({});
  opens = (name) => ({ profile: person(name), currentJobs: [] });
  await run(regular());
  expect(names()).toEqual(["a"]);
});

test("close matches that already wait hold back new searches, loose ones do not", async () => {
  // A close title match qualifies about twice as often as a loose one.
  const waiting = (title: string) => ({
    targeting: "", searches: {},
    people: Array.from({ length: 24 }, (_, index) => {
      const lead = person(`w${index}`, { title });
      return { personKey: `https-www-linkedin-com-in-w${index}`, lead, signals: [
        { lead, signalType: "profile_search", signalSource: "LinkedIn title", signalText: "", signalUrl: "", signalObservedAt: ago(5), leadReason: "" },
      ] };
    }),
  });
  verdict = () => { throw new LeadFilterCapReached(); };
  backlog = waiting("Head of Sales at Acme");
  await run(regular(), { target: 5 });
  expect(asked.filter((call) => call.startsWith("search "))).toEqual([]);

  backlog = waiting("Sales operations partner");
  await run(regular(), { target: 5 });
  expect(asked.some((call) => call.startsWith("search "))).toBe(true);
});

const commenter = (name: string, hoursAgo: number) => {
  const lead = person(name, { location: "" });
  return { personKey: `https-www-linkedin-com-in-${name}`, lead, signals: [
    { lead, signalType: "post_comment", signalSource: "connected account own post", signalText: question, signalUrl: "", signalObservedAt: ago(hoursAgo), leadReason: "" },
  ] };
};

test("people who wait for a profile view do not stop the searches", async () => {
  // Views run out on most days, so they pile up. Counted like everyone else,
  // 150 of them would end people search for that agent.
  backlog = {
    targeting: "", searches: {},
    people: Array.from({ length: 150 }, (_, index) => commenter(`w${index}`, 24)),
  };
  opens = () => null;
  shows = (query) => query.startsWith("Head of Sales in") ? { people: [person("found")] } : {};
  await run(regular());
  expect(names()).toEqual(["found"]);
  expect(waitingNames()).toHaveLength(150);
});

test("someone who commented over a month ago is not a warm lead any more", async () => {
  backlog = { targeting: "", searches: {}, people: [commenter("old", 31 * 24), commenter("new", 29 * 24)] };
  await run(regular());
  expect(names()).toEqual(["new"]);
});

test("a search that shows only people we know is not an empty search", async () => {
  // The fallback for an empty search is up to 18 more searches on an account.
  shows = () => ({ shown: 10 });
  await run(regular());
  expect(asked.some((call) => call.startsWith("post search"))).toBe(false);
  expect(asked.every((call) => !call.includes("search Head of Sales United States"))).toBe(true);
  expect(logs.filter((entry) => entry.status === "error")).toEqual([]);
});

test("the country becomes a search word once LinkedIn has nobody more to show for it", async () => {
  shows = (query) => query.includes(" in ") ? { ended: true } : { people: query.includes("United States") ? [person("a")] : [] };
  await run(regular());
  expect(asked).toContain("search Head of Sales United States");
  // Worldwide results are people from the wrong country.
  expect(asked).not.toContain("search Head of Sales");
  expect(names()).toEqual(["a"]);
});

test("an account LinkedIn holds back to three people still asks with the country in words", async () => {
  shows = (query) => query.includes(" in ") ? { shown: 3 } : { people: query.includes("United States") ? [person("a")] : [] };
  await run(regular());
  expect(names()).toEqual(["a"]);
});

// The country in words is a short list. Once it was read to the end, accounts
// that see nobody in the country itself never searched worldwide again.
test("the worldwide search goes on after the country in words has been read to the end", async () => {
  shows = (query) => query.includes("United States") ? { ended: !query.includes(" in ") } : { people: [person("a")] };
  await run(regular());
  expect(names()).toEqual(["a"]);
});

test("nobody at all still widens the search and says so", async () => {
  expect((await run(regular())).searchProblem).toBe("empty");
  expect(asked).toContain("search Head of Sales");
  expect(asked.some((call) => call.startsWith("post search"))).toBe(true);
  expect(logs.some((entry) => entry.status === "error" && entry.message.includes("returned 0 profiles"))).toBe(true);
});

test("job titles are not blamed for a search that got no answer, or for a paused account", async () => {
  // Who changes good titles because LinkedIn was down finds fewer people from then on.
  let searches = 0;
  shows = () => {
    if (searches++ % 2) throw new LinkedInResponseError(503, "LinkedIn could not be reached");
    return {};
  };
  expect((await run(regular())).searchProblem).toBe("failed");
  // The agent's own account is paused. A colleague's went on and showed nobody.
  shows = () => ({});
  accounts = [{ accountId: "account" }, { accountId: "colleague" }];
  pausedUntil = Date.now() + HOUR;
  expect((await run(regular())).searchProblem).toBe("paused");
});

test("LinkedIn refusing the first request is visible even when it stops the whole search", async () => {
  shows = () => { throw refused(); };
  expect((await run(regular())).searchProblem).toBe("failed");
  expect(asked.filter((call) => call.startsWith("search "))).toHaveLength(1);
});

test("a self-hosted zero-lead run logs counts without printing the profiles or search terms", async () => {
  const local = process.env.RUN_LOCALLY;
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    process.env.RUN_LOCALLY = "TRUE";
    shows = () => ({ people: [person("private-name")] });
    verdict = () => ({ unscored: "unavailable" });
    const result = await run(regular());
    expect(result.searchProblem).toBe("scoring");
    const output = log.mock.calls.flat().join(" ");
    expect(output).toContain("0 new leads");
    expect(output).toContain("scoring unavailable: 1");
    expect(output).not.toContain("private-name");
    expect(output).not.toContain("Head of Sales");
  } finally {
    log.mockRestore();
    if (local === undefined) delete process.env.RUN_LOCALLY;
    else process.env.RUN_LOCALLY = local;
  }
});

test("while LinkedIn pauses people search a run asks for nothing and says when to come back", async () => {
  pausedUntil = Date.now() + HOUR;
  const result = await run(regular(), { attempt: 0 });
  expect(result.searchPausedUntil).toBe(pausedUntil);
  expect(result.searchProblem).toBe("paused");
  expect(asked).toEqual([]);
  expect(logs).toEqual([]);
});

test("a run held to LinkedIn's monthly search limit reports it, unless it searched for nobody", async () => {
  shows = () => ({ people: [person("a")] });
  expect((await run(regular())).searchProblem).toBeUndefined();
  limited = true;
  expect((await run(regular())).searchProblem).toBe("limited");
  // Steal Customers reads posts and comments. The limit is not what holds it back.
  expect((await run(steal())).searchProblem).toBeUndefined();
});

test("people who wait are still judged while people search is paused", async () => {
  shows = () => ({ people: ["a", "b"].map((name) => person(name)) });
  verdict = () => { throw new LeadFilterCapReached(); };
  await run(regular());
  pausedUntil = Date.now() + HOUR;
  shows = () => ({});
  verdict = wanted;
  await run(regular());
  expect(names()).toEqual(["a", "b"]);
  expect(asked.some((call) => call.startsWith("post search"))).toBe(false);
});

test("an agent that asks for other people starts its searches from the top", async () => {
  shows = () => ({ people: [person("a")] });
  await run(regular());
  backlog.searches = { "account|people|Head of Sales": { until: Date.now() + HOUR } };
  await run(regular());
  expect(Object.keys(backlog.searches)).toHaveLength(1);
  await run({ ...regular(), prompt: "Sales leaders at banks" });
  expect(backlog.searches).toEqual({});
});

// ---------------------------------------------------------------- the user's changes

test("a run stops when the user pauses, changes or deletes the agent", async () => {
  for (const [change, kept] of [
    [() => { stored = { ...regular(), status: "paused" }; }, ["b", "c"]],
    [() => { stored = { ...regular(), filters: { ...regular().filters, titles: ["CEO"] } }; }, ["b", "c"]],
    // Nothing may be stored for an agent that is gone.
    [() => { stored = null; }, null],
  ] as const) {
    backlog = { people: [], searches: {}, targeting: "{}" };
    saved = [];
    leads = [];
    shows = () => ({ people: ["a", "b", "c"].map((name) => person(name)) });
    opens = (name) => {
      change();
      return { profile: person(name), currentJobs: [] };
    };
    await run(regular());
    expect(views()).toEqual(["a"]);
    if (kept) expect(waitingNames()).toEqual([...kept]);
    else expect(backlog.targeting).toBe("{}");
  }
});

test("the pause a running agent sets on itself does not stop it", async () => {
  shows = () => ({ people: ["a", "b"].map((name) => person(name)) });
  opens = (name) => {
    stored = { ...regular(), status: "running", runStartedAt: ago(0), updatedAt: ago(0), peopleEngineCursor: { sourceKey: "x", updatedAt: ago(0) } };
    return { profile: person(name), currentJobs: [] };
  };
  await run(regular());
  expect(names()).toEqual(["a", "b"]);
});

// ---------------------------------------------------------------- profile views

test("a view that turns someone down is not spent on them again", async () => {
  shows = () => ({ people: [person("a", { location: "" })] });
  opens = (name) => ({ profile: person(name, { location: "Paris, France" }), currentJobs: [] });
  await run(regular());
  expect(views()).toEqual(["a"]);
  await run(regular());
  expect(views()).toEqual([]);
  // Asking for another place is a new question about the same person.
  await run({ ...regular(), filters: { ...regular().filters, locations: ["France"] } });
  expect(names()).toEqual(["a"]);
});

test("where someone lives and works is looked up once for all agents that ask the same", async () => {
  shows = () => ({ people: [person("far", { location: "" }), person("other", { title: "" })] });
  opens = (name) => name === "far"
    ? { profile: person(name, { location: "Paris, France" }), currentJobs: [] }
    : { profile: person(name, { title: "Accountant" }), currentJobs: [{ title: "Accountant", company: "Acme" }] };
  await run(regular());
  expect(views()).toEqual(["far", "other"]);
  await run({ ...regular(), id: "second", prompt: "Sales leaders who hire" });
  expect(views()).toEqual([]);
  // Another title is a new question about the one, another place about the other.
  await run({ ...regular(), id: "third", filters: { ...regular().filters, titles: ["Accountant"] } });
  expect(views()).toEqual(["other"]);
});

test("blocking one more country does not open the people of the first one again", async () => {
  blocked = new Set(["france"]);
  shows = () => ({ people: [person("a", { location: "" })] });
  opens = (name) => ({ profile: person(name, { location: "Paris, France" }), currentJobs: [] });
  await run(regular());
  blocked = new Set(["france", "india"]);
  await run(regular());
  expect(views()).toEqual([]);
});

test("the facts about an employer are read for people who get judged, not for the rest", async () => {
  shows = () => ({ people: [person("a"), person("b")] });
  opens = (name) => name === "a"
    ? { profile: person(name), currentJobs: [] }
    : { profile: person(name, { title: "Accountant" }), currentJobs: [{ title: "Accountant", company: "Acme" }] };
  await run(regular());
  expect(asked.filter((call) => call.startsWith("company "))).toEqual(["company Acme"]);
});

test("someone in a blocked country is looked up once for all agents", async () => {
  blocked = new Set(["france"]);
  shows = () => ({ people: [person("a", { location: "" })] });
  opens = (name) => ({ profile: person(name, { location: "Paris, France" }), currentJobs: [] });
  await run(regular());
  expect(views()).toEqual(["a"]);
  await run({ ...regular(), id: "other", filters: { ...regular().filters, locations: ["France"] } });
  expect(views()).toEqual([]);
  expect(saved).toEqual([]);
});

test("the day's last lead ends the run before another profile is opened", async () => {
  shows = () => ({ people: ["a", "b", "c"].map((name) => person(name)) });
  await run(regular(), { target: 1 });
  expect(views()).toEqual(["a"]);
  expect(waitingNames()).toEqual(["b", "c"]);
});

test("a slogan as headline does not hide the job someone holds", async () => {
  shows = () => ({ people: [person("a"), person("b")] });
  opens = (name) => ({
    profile: person(name, { title: "Helping teams win" }),
    currentJobs: name === "a"
      ? [{ title: "Head of Sales", company: "Acme" }]
      // A side role elsewhere is not the job at the company shown.
      : [{ title: "Accountant", company: "Acme" }, { title: "Head of Sales", company: "Side Project" }],
  });
  await run(regular());
  expect(saved.map((lead) => [lead.name, lead.title])).toEqual([["a", "Head of Sales"]]);
});

test("the reason on a lead claims a title match only when there is one", async () => {
  shows = (query) => ({ people: query.startsWith("Head of Sales in") ? [person("a"), person("b", { title: "" })] : [] });
  await run(regular());
  expect(saved.map((lead) => lead.leadReason)).toEqual([
    "Job title match: Head of Sales",
    'Found by searching "Head of Sales"',
  ]);
});

test("a lead another agent saved first is not counted as this one's", async () => {
  shows = () => ({ people: [person("a")] });
  save = (lead) => { lead.sourceAgentId = "other"; };
  expect((await run(regular())).leadsAdded).toBe(0);
});

test("someone judged under another link is skipped by later searches too", async () => {
  shows = () => ({ people: [person("a")] });
  processed.add("a");
  await run(regular());
  expect(views()).toEqual([]);
  expect(rejected.has("https-www-linkedin-com-in-a")).toBe(true);
});

// ---------------------------------------------------------------- comments

const question = "How does this work with outbound calls?";
const post = (id: string, extra: Partial<Post> = {}): Post =>
  ({ id, text: "Our outbound launch", created_at: ago(24), ...extra });

test("people who comment on the user's own posts are found, the user is not", async () => {
  posts = { sender: [post("own")] };
  comments = { own: [
    { profile: person("sender"), text: "Thanks for the question everyone" },
    { profile: person("buyer"), text: question },
  ] };
  // Once a day is enough, later runs of the day leave the account alone.
  await run(regular(), { attempt: 1 });
  expect(asked).not.toContain("posts sender");
  await run(regular(), { attempt: 0 });
  expect(views()).toEqual(["buyer"]);
  expect(saved[0]).toMatchObject({ name: "buyer", signalType: "post_comment", leadReason: "Commented on your post" });
});

test("one post that cannot be read costs that post, not the competitor", async () => {
  posts = { rival: [post("p1"), post("p2")] };
  comments = { p1: new Error("Timed out"), p2: [{ profile: person("buyer"), text: question, createdAt: ago(5) }] };
  await run(steal());
  expect(names()).toEqual(["buyer"]);
  expect(logs.filter((entry) => entry.status === "error").map((entry) => entry.message)).toEqual([
    "competitor rival: 1 of 2 posts could not be read: Timed out",
  ]);
});

test("a competitor page that will not open still leaves its staff's posts", async () => {
  posts = { rival: new Error("LinkedIn did not open this company page."), rep: [post("p1")] };
  staff = [person("rep")];
  comments = { p1: [{ profile: person("buyer"), text: question, createdAt: ago(5) }] };
  await run(steal());
  expect(names()).toEqual(["buyer"]);
});

test("the competitor's staff and a post's author are never leads", async () => {
  posts = { rival: [post("p1", { author: person("founder") })] };
  staff = [person("rep")];
  comments = { p1: ["rep", "founder", "buyer"].map((name) => ({ profile: person(name), text: question, createdAt: ago(5) })) };
  await run(steal());
  expect(names()).toEqual(["buyer"]);
});

test("the writer of a post found by a search can be a buyer, unlike the competitor's own", async () => {
  // They asked the question the seller answers, and replied under their post.
  found = [post("p1", { author: person("asker") })];
  comments = { p1: [{ profile: person("asker"), text: question, createdAt: ago(5) }] };
  await run(steal());
  expect(names()).toEqual(["asker"]);
});

test("a competitor link typed in capitals is the same page", async () => {
  posts = { Rival: [post("p1")] };
  comments = { p1: [{ profile: person("buyer"), text: question, createdAt: ago(5) }] };
  await run({ ...steal(), signalSources: { ...steal().signalSources!, competitorUrls: ["https://www.LinkedIn.com/Company/Rival/posts/"] } });
  expect(names()).toEqual(["buyer"]);
});

test("half a staff list is not kept, or the missing staff would be leads for days", async () => {
  staff = [person("rep")];
  posts = { rival: [post("p1")] };
  await run(steal());
  expect(storedStaff).toHaveLength(1);
  storedStaff = [];
  pausedUntil = Date.now() + HOUR;
  const result = await run(steal());
  expect(storedStaff).toEqual([]);
  expect(result.finished).toBe(false);
});

test("a refused account ends all reading, or every post adds to the block", async () => {
  posts = { rival: refused(), second: [post("p1")] };
  await run({ ...steal(), signalSources: {
    competitorUrls: ["rival", "second"].map((name) => `https://www.linkedin.com/company/${name}`), founderUrls: [], keywords: [],
  } });
  expect(asked).toEqual(["posts rival"]);
});

// LinkedIn guards its search page more than its posts. The buyers under the
// competitor's own posts were lost with the staff search, on every run.
test("a refused staff search does not keep the competitor's page from being read", async () => {
  posts = { rival: [post("p1")] };
  comments = { p1: [{ profile: person("buyer"), text: question, createdAt: ago(5) }] };
  staff = refused();
  const result = await run(steal());
  expect(names()).toEqual(["buyer"]);
  expect(result.finished).toBe(false);
});

test("a Steal run that was cut short says so, or its next try would only come tomorrow", async () => {
  posts = { rival: [post("p1")] };
  comments = { p1: [{ profile: person("buyer"), text: question, createdAt: ago(5) }] };
  verdict = () => ({ fitScore: 40, scoreReasons: [], summary: "", unscored: "unavailable" });
  expect((await run(steal())).finished).toBe(false);
  verdict = wanted;
  comments = { p1: refused() };
  expect((await run(steal())).finished).toBe(false);
  comments = {};
  expect((await run(steal())).finished).toBe(true);
  // LinkedIn may answer in half an hour, but a wrong link stays wrong.
  posts = { rival: new Error("The operation timed out") };
  expect((await run(steal())).finished).toBe(false);
  posts = { rival: new LinkedInResponseError(404, "Check the link") };
  expect((await run(steal())).finished).toBe(true);
});

test("while nobody can be looked up, a commenter who may live in a blocked country waits", async () => {
  posts = { rival: [post("p1")] };
  comments = { p1: [{ profile: person("buyer", { location: "" }), text: question, createdAt: ago(5) }] };
  opens = () => null;
  blocked = new Set(["india"]);
  await run(steal());
  expect(saved).toEqual([]);
  expect(waitingNames()).toEqual(["buyer"]);
  blocked = new Set();
  await run(steal());
  expect(names()).toEqual(["buyer"]);
});

test("a Steal Customers agent looks for buyers of what My Product says today", async () => {
  posts = { rival: [post("p1")] };
  comments = { p1: [{ profile: person("buyer"), text: question, createdAt: ago(5) }] };
  await run(steal(), { profile: { companyName: "Sender", description: "Calls every new signup" } as ProductProfile });
  expect(judged[0].agent.prompt).toContain("Calls every new signup");
  expect(judged[0].agent.prompt).not.toContain("old product");
});

test("a comment that waited too long, or belongs to a dropped competitor, is not used", async () => {
  posts = { rival: [post("p1")] };
  comments = { p1: [{ profile: person("buyer"), text: question, createdAt: ago(5) }] };
  verdict = () => { throw new LeadFilterCapReached(); };
  await run(steal());
  expect(waitingNames()).toEqual(["buyer"]);
  posts = {};
  const left = structuredClone(backlog);
  // Watching one more competitor says nothing against this one's commenters.
  const more = { ...steal().signalSources!, competitorUrls: ["https://www.linkedin.com/company/other", ...steal().signalSources!.competitorUrls] };
  await run({ ...steal(), signalSources: more });
  expect(waitingNames()).toEqual(["buyer"]);
  backlog = structuredClone(left);
  await run({ ...steal(), signalSources: { ...steal().signalSources!, competitorUrls: ["https://www.linkedin.com/company/other"] } });
  expect(backlog.people).toEqual([]);

  // Intent Signals watches competitors too.
  const watching = (company: string): Agent => ({
    ...regular(), mode: "signals",
    signalSources: { triggers: ["competitor_engagement"], competitorUrls: [`https://www.linkedin.com/company/${company}`], founderUrls: [], keywords: [] },
  });
  backlog = { people: [], searches: {}, targeting: "" };
  posts = { rival: [post("p1")] };
  const profile = { companyName: "Sender", description: "Calls every new signup" } as ProductProfile;
  await run(watching("rival"), { profile });
  expect(waitingNames()).toEqual(["buyer"]);
  posts = {};
  // The comment is as good as before when only the description changes.
  await run({ ...watching("rival"), prompt: "Sales leaders at banks" }, { profile });
  expect(waitingNames()).toEqual(["buyer"]);
  await run(watching("other"), { profile });
  expect(backlog.people).toEqual([]);

  backlog = left;
  setSystemTime(Date.now() + 8 * 24 * HOUR);
  verdict = wanted;
  await run(steal());
  expect(saved).toEqual([]);
});

test("a competitor linked by number is named by its own posts", async () => {
  posts = { "12345678": [post("p1", { author: { name: "Rival Inc" } as Person })] };
  comments = { p1: [{ profile: person("buyer"), text: question, createdAt: ago(5) }] };
  await run({ ...steal(), signalSources: { competitorUrls: ["https://www.linkedin.com/company/12345678"], founderUrls: [], keywords: [] } });
  expect(saved[0].signalSource).toBe("competitor Rival Inc");
});
