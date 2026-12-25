import { beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import type { BackfeedState } from "./backfeed";
import { LinkedInResponseError } from "./linkedin-errors";
import type { Agent, Lead, LinkedInAccount, ProductProfile } from "./types";

mock.module("server-only", () => ({}));

type Person = { name: string; title: string; company: string; location: string; linkedInUrl: string; providerProfileId: string };
type Post = { id: string; text: string; created_at: string };
type Backlog = { people: Array<{ personKey: string }>; searches: Record<string, { until: number }>; targeting: string };

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const person = (name: string, extra: Partial<Person> = {}): Person => ({
  name, title: "Head of Sales", company: "", location: "Boston, United States",
  linkedInUrl: `https://www.linkedin.com/in/${name}`, providerProfileId: `id-${name}`, ...extra,
});
const people = (count: number) => Array.from({ length: count }, (_, index) => person(`p${index}`));

// One workspace, kept between runs the way the database keeps it.
let accounts: string[];
let agents: Partial<Agent>[];
let leads: Lead[];
let backlog: Backlog;
let processed: Set<string>;
let viewsUsed: number;
let state: Partial<BackfeedState>;
// How often the database still answers.
let answers: number;
let summary: string;

// What LinkedIn answers.
let found: Person[];
let postsOf: Record<string, number[]>;
let topicPosts: Post[];
let comments: Array<{ profile: Person; text: string; createdAt: string }>;
let onComments: () => void;
let onPosts: (identifier: string) => void;
let pausedAccount: string;
let refuses: string;
let fails: string;
let saveFails: boolean;
let releaseFails: boolean;
// The agent as the database has it by now, when that is not what the run got.
let changedTo: Agent | null;
let blockedCompanies: string[];
let self: Person | null;

// Everything the run asked LinkedIn for, in order.
let asked: string[];
let judged: string[];
const ask = (call: string) => {
  asked.push(call);
  if (refuses && call.startsWith(refuses)) throw new LinkedInResponseError(429, "Too many requests");
  if (fails && call.startsWith(fails)) throw new LinkedInResponseError(403, "Private profile");
};

const firebase = await import("./firebase");
// Only the workspace's Backfeed record.
mock.module("./firebase", () => ({
  ...firebase,
  getDb: () => ({ collection: () => ({ doc: () => ({
    get: async () => {
      if (!answers) throw new Error("The database did not answer.");
      answers -= 1;
      return { data: () => state };
    },
    set: async (value: Partial<BackfeedState>, options: { merge?: boolean }) => {
      if (!options.merge) throw new Error("This would lose the rest of the record.");
      state = { ...state, ...value, topics: { ...state.topics, ...value.topics } };
    },
  }) }) }),
}));
mock.module("./data", () => ({
  consumeProfileViewBudget: async (_account: string, limit: number) => viewsUsed < limit && Boolean(viewsUsed += 1),
  getAgent: async () => changedTo ?? agent,
  listAgents: async () => agents,
  listLeads: async () => leads,
  listLinkedInAccounts: async () => accounts.map((id) => ({ id, accountId: id })),
  loadWorkspaceLeadRejections: async () => () => false,
  profileViewsToday: async () => viewsUsed,
  logAutomationRun: async (entry: { status: string; message: string }) => { if (entry.status !== "error") summary = entry.message; },
  markLeadSignalPromoted: async () => {},
  readDiscoveryBacklog: async () => structuredClone(backlog),
  saveDiscoveryBacklog: async (_agent: Agent, next: Backlog) => {
    backlog = structuredClone(next);
    return next.people.length;
  },
  readSignalCache: async () => null,
  writeSignalCache: async () => {},
  saveLeadRejections: async () => {},
  updateAgentPeopleEngineCursor: async () => true,
  upsertLeadSignal: async (signal: object) => ({ signal: { ...signal, id: "signal" } }),
  upsertLead: async (_workspace: string, group: string, lead: Partial<Lead>) => {
    if (saveFails) throw new Error("The database did not answer.");
    const row = { ...lead, id: lead.name, groupIds: [group] } as Lead;
    leads.push(row);
    return row;
  },
}));
mock.module("./blacklist", () => ({
  getBlockedCountryKeys: async () => ({ countries: new Set(), companies: new Set(blockedCompanies) }),
}));
mock.module("./workspace-lead-history", () => ({
  wasWorkspaceLeadProcessed: async (_workspace: string, lead: Partial<Lead>) => processed.has(lead.name || ""),
  releaseWorkspaceLead: async (_workspace: string, lead: Partial<Lead>) => {
    if (releaseFails) throw new Error("The database did not answer.");
    processed.delete(lead.name || "");
  },
}));
mock.module("./lead-qualification", () => ({
  LeadFilterCapReached: class extends Error {},
  // As the real one: a person has one verdict per workspace, and a company that
  // does not fit only counts once it is known.
  scoreLeadForProduct: async (lead: Partial<Lead>) => {
    if (processed.has(lead.name || "")) return { fitScore: 0, scoreReasons: [], summary: "", unscored: "processed" };
    processed.add(lead.name || "");
    judged.push(lead.name || "");
    const fits = !lead.name?.startsWith("misfit") && !(lead.name?.startsWith("hotelier") && lead.company);
    return { fitScore: fits ? 90 : 40, scoreReasons: [], summary: "", questionKey: "q" };
  },
}));
mock.module("./intent-signals", () => ({ findSignalEvents: async () => [], findSignalCompanyPeople: async () => [] }));
mock.module("./linkedin", () => ({
  getLinkedInPostCreatedAt: (post: Post) => post.created_at,
  getLinkedInPostCreatedAtRaw: (post: Post) => post.created_at,
  getLinkedInPostId: (post: Post) => post.id,
  getLinkedInPostText: (post: Post) => post.text,
  getLinkedInPostUrl: (post: Post) => `https://www.linkedin.com/feed/update/${post.id}`,
  linkedInSearchLimitReached: () => false,
  linkedInPeopleSearchPausedUntil: (account: string) => account === pausedAccount ? Date.now() + DAY : 0,
  listLinkedInPostComments: async ({ postId }: { postId: string }) => {
    ask(`comments ${postId}`);
    onComments();
    return comments;
  },
  listLinkedInPostReactions: async () => [],
  listLinkedInPostsForProfile: async ({ identifier }: { identifier: string }) => {
    ask(`posts ${identifier}`);
    onPosts(identifier);
    return (postsOf[identifier.replace("id-", "")] || []).map((days) => ({ id: `${identifier}-${days}`, text: "", created_at: ago(days) }));
  },
  normalizeLinkedInActor: (profile?: Person) => profile || null,
  profileSearchKeys: (profile: { linkedInUrl?: string }) => [profile.linkedInUrl || ""].filter(Boolean),
  retrieveLinkedInCompanyEvidence: async () => null,
  retrieveOwnLinkedInProfile: async () => self,
  retrieveLinkedInProfileAndJobs: async ({ identifier }: { identifier: string }) => {
    if (viewsUsed >= 75) return null;
    viewsUsed += 1;
    ask(`view ${identifier}`);
    return { profile: person(identifier, { company: "Acme" }), currentJobs: [] };
  },
  searchLinkedInEmployeesAtCompany: async () => [],
  searchLinkedInPosts: async ({ keywords }: { keywords: string }) => {
    ask(`post search ${keywords}`);
    return topicPosts;
  },
  searchLinkedInProfiles: async ({ outcome }: { outcome: { shown: number } }) => {
    outcome.shown += found.length;
    const shown = found;
    found = [];
    return shown;
  },
  searchLinkedInProfilesAtCompanies: async () => [],
  takeLinkedInSearchLimitNotice: () => false,
  takeLinkedInSearchPauseNotice: () => false,
}));
const { runPeopleEngineForAgent } = await import("./people-engine");
const { backfeedKind } = await import("./backfeed");

let agent: Agent;
let profile: ProductProfile;
const names = () => leads.map((lead) => lead.name);
const lead = (name: string) => leads.find((item) => item.name === name)!;
const kindOf = (name: string) => backfeedKind(lead(name), Date.now()).kind;
const calls = (start: string) => asked.filter((call) => call.startsWith(start));
// The finder also searches posts for the job titles it looks for.
const topicsRead = () => calls("post search ").map((call) => call.slice(12)).filter((words) => profile.keywords.includes(words));

async function run(backfeedEnabled = true) {
  asked = [];
  judged = [];
  return runPeopleEngineForAgent({
    agent, account: { id: "account", accountId: "account" } as LinkedInAccount, profile,
    timezone: "UTC", locationSlot: 1, backfeedEnabled,
  });
}

beforeEach(() => {
  setSystemTime();
  agent = {
    id: "agent", workspaceId: "ws", mode: "filters", name: "Test", status: "running",
    targetGroupId: "group", targetGroupName: "Test", createdAt: ago(1), updatedAt: ago(1), nextRunAt: ago(0),
    prompt: "Sales leaders", peopleEngineCursor: { sourceKey: "", updatedAt: ago(1) },
    filters: { titles: ["Head of Sales"], locations: ["United States"], industries: ["Software"], keywords: ["revenue"] },
  } as Agent;
  profile = { keywords: [], keyFeatures: ["Follow ups"] } as unknown as ProductProfile;
  accounts = ["account"];
  agents = [agent];
  leads = [];
  backlog = { people: [], searches: {}, targeting: "" };
  processed = new Set();
  viewsUsed = 0;
  state = {};
  answers = Infinity;
  found = [];
  postsOf = {};
  topicPosts = [];
  comments = [];
  onComments = () => {};
  onPosts = () => {};
  pausedAccount = "";
  refuses = "";
  fails = "";
  saveFails = false;
  releaseFails = false;
  changedTo = null;
  blockedCompanies = [];
  self = null;
});

// -------------------------------------------------------- people who post

test("a searched person who posted this month is saved as one, so Backfeed invites them first", async () => {
  found = [person("quiet"), person("poster"), person("retired")];
  // LinkedIn puts a pinned post first, whatever its age.
  postsOf = { poster: [50, 20, 4], retired: [90] };
  await run();
  // Quiet people fit as well, so the user still gets them.
  expect(names().sort()).toEqual(["poster", "quiet", "retired"]);
  expect(["poster", "quiet", "retired"].map(kindOf)).toEqual(["poster", "search", "search"]);
  expect(lead("poster")).toMatchObject({
    signalUrl: "https://www.linkedin.com/feed/update/id-poster-4",
    signalText: "Head of Sales",
    leadReason: "Job title match: Head of Sales",
  });
  expect(Date.parse(lead("poster").signalObservedAt!)).toBeCloseTo(Date.now() - 4 * DAY, -4);
  expect(lead("poster").linkedinActivityAt).toBe(lead("poster").signalObservedAt);
  expect(summary).toContain("posts checked: 3, of them posting: 1");
});

test("the day's reads go to the posts of people who fit, and to opening the ones who post", async () => {
  found = [person("poster"), person("misfit"), person("quiet")];
  postsOf = { poster: [4] };
  await run();
  // Opened at once, before the run can end or its reads can run out.
  expect(asked).toEqual(["posts id-poster", "view poster", "posts id-quiet"]);
  expect(viewsUsed).toBe(3);
});

test("nobody goes to the front of the invites before their company has been looked at", async () => {
  // Their search cards look alike: a fitting title and no company.
  found = [person("buyer"), person("hotelier")];
  postsOf = { buyer: [4], hotelier: [4] };
  await run();
  expect(names()).toEqual(["buyer"]);
  // Restrictions, and an invite note that names the company, go by this.
  expect(lead("buyer").company).toBe("Acme");
  expect(summary).toContain("posts checked: 2, of them posting: 2");
  // Both are done, so neither waits for the next run.
  expect(backlog.people).toEqual([]);
});

test("someone who posts is the first to be opened in the next run when this one ends before that", async () => {
  found = [person("a"), person("poster"), person("b")];
  postsOf = { poster: [4] };
  onPosts = (identifier) => { if (identifier === "id-poster") changedTo = { ...agent, status: "paused" }; };
  await run();
  expect(names()).toEqual(["a"]);
  changedTo = null;
  await run();
  expect(asked.filter((call) => !call.startsWith("post search"))).toEqual(["view poster", "posts id-b"]);
  expect(names()).toEqual(["a", "poster", "b"]);
  expect(kindOf("poster")).toBe("poster");
});

test("someone whose first verdict cannot be taken back is saved with it, and not lost", async () => {
  found = [person("poster")];
  postsOf = { poster: [4] };
  releaseFails = true;
  await run();
  expect(asked).toEqual(["posts id-poster"]);
  expect(kindOf("poster")).toBe("poster");
});

test("what a search card leaves out is looked up before anyone is turned down or invited for it", async () => {
  const opensFirst = async (title = "Head of Sales") => {
    leads = [];
    processed.clear();
    viewsUsed = 0;
    postsOf = { poster: [4] };
    found = [person("poster", { title })];
    await run();
    expect(asked).toEqual(["view poster", "posts id-poster"]);
    expect(lead("poster").company).toBe("Acme");
    expect(Math.round((Date.now() - Date.parse(lead("poster").linkedinActivityAt!)) / DAY)).toBe(4);
    expect(kindOf("poster")).toBe("poster");
  };
  // The job, when the headline is a slogan.
  await opensFirst("Helping sales teams grow");
  // The company, when Settings block one: an invite to it must not go out.
  blockedCompanies = ["acme"];
  await opensFirst();
  blockedCompanies = [];
  // The size of the company, when the agent asks for one.
  agent.prompt = "Sales leaders at companies with 10 to 50 employees";
  await opensFirst();
});

test("a card that does not say where someone lives is not enough, so they are opened first", async () => {
  found = [person("somewhere", { location: "" })];
  await run();
  expect(asked).toEqual(["view somewhere", "posts id-somewhere"]);
});

test("posts are read by member id alone, because any other way costs a view on top", async () => {
  found = [person("a", { providerProfileId: "" })];
  await run();
  expect(asked).toEqual([]);
  expect(names()).toEqual(["a"]);
});

test("ten of the day's 75 reads stay free for people who can only be judged by opening them", async () => {
  found = people(75);
  await run();
  expect(viewsUsed).toBe(65);
  // The rest are leads all the same.
  expect(names()).toHaveLength(75);
});

test("two agents of an account share the reads, or the later one would hardly get an invite out", async () => {
  const waiting = (id: string) => ({ ...agent, id, status: "active" as const });
  agents = [agent, waiting("second")];
  found = people(60);
  await run();
  expect(calls("posts")).toHaveLength(33);
  // A topic and the profiles it takes come out of the same share.
  viewsUsed = 0;
  aboutTopic();
  found = people(60).map((item) => person(`more${item.name}`));
  await run();
  expect(calls("view")).toHaveLength(2);
  expect(calls("posts")).toHaveLength(33 - 2 - 2);
  // Among forty agents they are more than all of it.
  agents = Array.from({ length: 40 }, (_, index) => waiting(`other${index}`));
  state = {};
  viewsUsed = 0;
  aboutTopic();
  comments = [{ profile: person("newbuyer", { location: "" }), text: question, createdAt: ago(2) }];
  found = [person("last")];
  await run();
  expect(asked).toEqual(["post search cold outreach", "comments p1", "view newbuyer"]);
});

test("someone whose lead could not be saved is saved in the next run, marked as posting once", async () => {
  found = [person("poster")];
  postsOf = { poster: [4] };
  saveFails = true;
  await run();
  expect(names()).toEqual([]);
  saveFails = false;
  await run();
  expect(lead("poster").signalSource).toBe('LinkedIn title "Head of Sales", also a post author');
  expect(kindOf("poster")).toBe("poster");
});

test("one read that LinkedIn turns down ends the reading for that run, and nobody is lost", async () => {
  for (const answer of ["refused", "failed"]) {
    leads = [];
    processed.clear();
    refuses = answer === "refused" ? "posts" : "";
    fails = answer === "failed" ? "posts" : "";
    found = people(3);
    await run();
    expect(asked).toEqual(["posts id-p0"]);
    expect(names()).toEqual(["p0", "p1", "p2"]);
  }
});

test("an account LinkedIn has just refused is not asked to open anyone either", async () => {
  found = [person("p0"), person("nowhere", { location: "" })];
  refuses = "posts";
  await run();
  expect(asked).toEqual(["posts id-p0"]);
  expect(summary).toContain("left for the next run: 1");
});

// -------------------------------------------------------- people who comment

const question = "How do you handle replies to cold outreach?";
const aboutTopic = () => {
  profile.keywords = ["cold outreach"];
  topicPosts = [{ id: "p1", text: "Our cold outreach playbook", created_at: ago(3) }];
  comments = [
    { profile: person("buyer", { location: "", title: "Sales lead, ex founder" }), text: question, createdAt: ago(2) },
    { profile: person("doer", { location: "" }), text: "Follow ups win us meetings.", createdAt: ago(2) },
    { profile: person("fan", { location: "" }), text: "Congrats!", createdAt: ago(2) },
    { profile: person("late", { location: "" }), text: question, createdAt: ago(20) },
  ];
};

test("people who ask something under a post about the product are judged before anyone a search found", async () => {
  aboutTopic();
  found = people(5);
  await run();
  expect(asked.slice(0, 2)).toEqual(["post search cold outreach", "comments p1"]);
  expect(judged.slice(0, 2).sort()).toEqual(["buyer", "doer"]);
  expect(kindOf("buyer")).toBe("topic");
  expect(lead("buyer")).toMatchObject({
    leadReason: "Commented on a post about cold outreach",
    engagementContext: { commentText: question },
  });
  // No question, but about something the product does.
  expect(names()).toContain("doer");
  // Praise and old comments never answered better.
  expect(names()).not.toContain("fan");
  expect(names()).not.toContain("late");
  // The search, the comments and two profiles, then five people's posts.
  expect(viewsUsed).toBe(9);
});

test("only posts that are opened cost a read, so the rest goes to people a search found", async () => {
  aboutTopic();
  topicPosts = [3, 30, 60].map((days) => ({ id: `p${days}`, text: "Our cold outreach playbook", created_at: ago(days) }));
  comments = [];
  await run();
  expect(topicsRead()).toEqual(["cold outreach"]);
  expect(calls("comments")).toEqual(["comments p3"]);
  expect(viewsUsed).toBe(2);
  // LinkedIn shows more than one page holds, and three is what a topic may cost.
  state = {};
  topicPosts = [1, 2, 3, 4].map((days) => ({ id: `q${days}`, text: "Our cold outreach playbook", created_at: ago(days) }));
  viewsUsed = 0;
  await run();
  expect(calls("comments")).toHaveLength(3);
  expect(viewsUsed).toBe(4);
});

test("the user's own answer under such a post does not make them their own lead", async () => {
  aboutTopic();
  self = person("buyer");
  await run();
  expect(names()).toEqual(["doer"]);
});

test("a topic is read on a day when enough people are waiting already, because those are colder", async () => {
  found = people(240);
  await run();
  expect(backlog.people.length).toBeGreaterThan(150);
  viewsUsed = 0;
  aboutTopic();
  await run();
  expect(topicsRead()).toEqual(["cold outreach"]);
  expect(judged.slice(0, 2).sort()).toEqual(["buyer", "doer"]);
});

test("an agent that was paused or deleted as its run began asks LinkedIn about no topic", async () => {
  aboutTopic();
  changedTo = { ...agent, status: "paused" };
  await run();
  expect(asked).toEqual([]);
  expect(state).toEqual({});
});

test("an agent reads one topic a day, and one that brought a lead comes back after a week", async () => {
  aboutTopic();
  profile.keywords = ["cold outreach", "sales follow up"];
  const read = async (daysLater: number) => {
    setSystemTime(Date.now() + daysLater * DAY);
    viewsUsed = 0;
    await run();
    return topicsRead();
  };
  expect(await read(0)).toEqual(["cold outreach"]);
  expect(await read(0)).toEqual([]);
  // This one finds only people the first one has already brought.
  expect(await read(1)).toEqual(["sales follow up"]);
  expect(await read(1)).toEqual([]);
  expect(await read(6)).toEqual(["cold outreach"]);
  expect(await read(8)).toEqual([]);
});

test("a topic that shows no post at all is asked again after a week, not a month", async () => {
  aboutTopic();
  topicPosts = [];
  await run();
  expect(topicsRead()).toEqual(["cold outreach"]);
  setSystemTime(Date.now() + 7 * DAY);
  viewsUsed = 0;
  await run();
  expect(topicsRead()).toEqual(["cold outreach"]);
});

test("two agents of a workspace sell the same product, so they never read about the same topic", async () => {
  aboutTopic();
  profile.keywords = ["cold outreach", "sales follow up"];
  const first = agent;
  await run();
  expect(topicsRead()).toEqual(["cold outreach"]);
  agent = { ...first, id: "second" };
  await run();
  expect(topicsRead()).toEqual(["sales follow up"]);
  agent = { ...first, id: "third" };
  await run();
  expect(topicsRead()).toEqual([]);
});

test("a topic that could not be finished with today's reads is left for tomorrow", async () => {
  aboutTopic();
  viewsUsed = 48;
  await run();
  expect(topicsRead()).toEqual([]);
  viewsUsed = 47;
  await run();
  expect(topicsRead()).toEqual(["cold outreach"]);
});

test("while LinkedIn has paused search on the agent's own account, no topic is searched on it", async () => {
  aboutTopic();
  // The search itself can still go through the other one.
  accounts = ["account", "other"];
  pausedAccount = "account";
  await run();
  expect(topicsRead()).toEqual([]);
});

test("LinkedIn refusing the topic search costs an agent that run, not the whole day", async () => {
  aboutTopic();
  profile.keywords = ["cold outreach", "sales follow up"];
  refuses = "post search";
  found = people(1);
  await run();
  expect(asked).toEqual(["post search cold outreach"]);
  await run();
  expect(asked).toEqual(["posts id-p0"]);
  expect(names()).toEqual(["p0"]);
});

// -------------------------------------------------------- when it does not

test("with Backfeed off, for leads nobody invites, and in a first run the user watches, the finder works as before", async () => {
  const asBefore: Array<[boolean, Partial<Agent>]> = [
    [false, {}], [true, { leadsOnly: true }], [true, { peopleEngineCursor: undefined }],
  ];
  const usual = agent;
  for (const [backfeed, kind] of asBefore) {
    agent = { ...usual, ...kind };
    leads = [];
    processed.clear();
    aboutTopic();
    found = [person("quiet"), person("poster")];
    postsOf = { poster: [4] };
    await run(backfeed);
    expect(asked).toEqual(["view quiet", "view poster"]);
    expect(leads.map((item) => item.leadReason)).toEqual(Array(2).fill("Job title match: Head of Sales"));
    expect(summary).not.toContain("posts checked");
  }
});

test("Steal Customers and Intent Signals agents find people their own way, and look for neither group", async () => {
  const usual = agent;
  const triggers = { triggers: ["funding"], competitorUrls: [], founderUrls: [], keywords: [] } as Agent["signalSources"];
  for (const kind of [{ mode: "steal_customers" }, { mode: "signals", signalSources: triggers }] as Partial<Agent>[]) {
    agent = { ...usual, ...kind };
    aboutTopic();
    await run();
    // What reading a topic would have left behind.
    expect(state).toEqual({});
    expect(summary).not.toContain("posts checked");
  }
});

test("a workspace looks only for the group that answers better there, and for neither when that is unknown", async () => {
  const asks = async (better: string[]) => {
    const chance = (kind: string) => kind === "search" ? 0.2 : better.includes(kind) ? 0.3 : 0.1;
    state = { kinds: ["search", "topic", "poster"].map((kind) => ({ kind, chance: chance(kind) })) as BackfeedState["kinds"] };
    leads = [];
    processed.clear();
    backlog = { people: [], searches: {}, targeting: "" };
    viewsUsed = 0;
    aboutTopic();
    comments = [];
    found = [person("quiet")];
    await run();
    return asked;
  };
  expect(await asks(["topic"])).toEqual(["post search cold outreach", "comments p1", "view quiet"]);
  expect(await asks(["poster"])).toEqual(["posts id-quiet"]);
  expect(await asks([])).toEqual(["view quiet"]);
  answers = 0;
  expect(await asks(["topic", "poster"])).toEqual(["view quiet"]);
  // It failed a moment later, so only the topics are unknown.
  answers = 1;
  expect(await asks(["topic", "poster"])).toEqual(["posts id-quiet"]);
});
