import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type { IntentSignalEvent } from "@/lib/intent-signals";

mock.module("server-only", () => ({}));
const previousModel = process.env.CLAUDE_MODEL;
const previousKey = process.env.ANTHROPIC_API_KEY;
process.env.CLAUDE_MODEL = "test";
process.env.ANTHROPIC_API_KEY = "test";
let picked: number | null = -1;
let kept: Array<Record<string, unknown>> | null = [];
const prompts: string[] = [];
mock.module("@anthropic-ai/sdk", () => ({
  default: class {
    messages = {
      create: async ({ messages }: { messages: { content: string }[] }) => {
        prompts.push(messages[0].content);
        return { content: [{ type: "text", text: JSON.stringify({ kept, match: picked }) }] };
      },
    };
  },
}));
const stored = new Map<string, unknown>();
mock.module("./data", () => ({
  readSignalCache: async (key: string) => (stored.has(key) ? stored.get(key) : null),
  writeSignalCache: async (key: string, value: unknown) => {
    stored.set(key, value);
  },
}));

const { findSignalCompanyPeople, findSignalEvents } = await import("./intent-signals");

const realFetch = globalThis.fetch;
const realKey = process.env.EXA_API_KEY;
let answers: unknown[] = [];
let requests: Array<Record<string, unknown>> = [];

beforeEach(() => {
  process.env.EXA_API_KEY = "test";
  stored.clear();
  answers = [];
  requests = [];
  picked = -1;
  prompts.length = 0;
  kept = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return Response.json({ results: answers.shift() ?? [] });
  }) as unknown as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  if (previousModel === undefined) delete process.env.CLAUDE_MODEL;
  else process.env.CLAUDE_MODEL = previousModel;
  if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = previousKey;
  if (realKey === undefined) delete process.env.EXA_API_KEY;
  else process.env.EXA_API_KEY = realKey;
});

const ORG = "https://exa.ai/library/organization/right";
const NAMESAKE = "https://exa.ai/library/organization/namesake";

function company(id: string, name: string, url: string, description = "") {
  return { url, title: name, entities: [{ id, type: "company", properties: { name, description } }] };
}

function person(slug: string, roles: Array<{ title: string; companyId: string; to?: string | null }>, location = "Boston") {
  return {
    url: `https://linkedin.com/in/${slug}`,
    entities: [{
      type: "person",
      properties: {
        name: slug,
        location,
        workHistory: roles.map((role) => ({
          title: role.title,
          dates: { to: role.to ?? null },
          company: { id: role.companyId, name: "Aleph" },
        })),
      },
    }],
  };
}

const event: IntentSignalEvent = {
  trigger: "hiring",
  text: "Aleph is hiring: Sales Development Representative",
  quote: "",
  url: "https://jobs.example.com/aleph/1",
  observedAt: "2026-12-10T00:00:00.000Z",
  company: { name: "Aleph", website: "", description: "FP&A software for finance teams" },
};

describe("findSignalCompanyPeople", () => {
  test("keeps only people working at the proven company right now", async () => {
    // "Aleph" is also an ad company. A message about this job post to its
    // people, or to someone who left, would be about the wrong company.
    answers = [
      [company(NAMESAKE, "Aleph", "https://alephholding.com", "Digital ads"), company(ORG, "Aleph", "https://getaleph.com", "FP&A platform")],
      [
        person("current", [{ title: "Head of Sales", companyId: ORG }]),
        person("namesake", [{ title: "Head of Sales", companyId: NAMESAKE }]),
        person("left", [{ title: "VP Sales", companyId: ORG, to: "2026-01-01" }]),
        person("second-job", [{ title: "Advisor", companyId: NAMESAKE }, { title: "Founder", companyId: ORG }]),
      ],
    ];
    picked = 1;
    const people = await findSignalCompanyPeople(event, ["Head of Sales", "Founder"], 20_000);
    expect(people).toEqual([
      { name: "current", title: "Head of Sales", linkedInUrl: "https://www.linkedin.com/in/current/", company: "Aleph", location: "Boston" },
      { name: "second-job", title: "Founder", linkedInUrl: "https://www.linkedin.com/in/second-job/", company: "Aleph", location: "Boston" },
    ]);
    expect(requests[1]).toMatchObject({ category: "people" });
  });

  test("the company's own website proves the match without asking the model", async () => {
    answers = [[company(ORG, "Aleph", "https://www.getaleph.com/")], [person("current", [{ title: "Founder", companyId: ORG }])]];
    const people = await findSignalCompanyPeople(
      { ...event, company: { ...event.company!, website: "getaleph.com" } },
      ["Founder"],
      20_000,
    );
    expect(people).toHaveLength(1);
    expect(prompts).toHaveLength(0);
  });

  test("a company that cannot be proven gets nobody, and no people search is paid for", async () => {
    answers = [[company(NAMESAKE, "Aleph", "https://alephholding.com", "Digital ads")]];
    picked = -1;
    expect(await findSignalCompanyPeople(event, ["Founder"], 20_000)).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  test("an invalid match cannot send outreach to the first namesake or poison the company cache", async () => {
    answers = [[company(NAMESAKE, "Aleph", "https://alephholding.com", "Digital ads")]];
    picked = null;
    await expect(findSignalCompanyPeople(event, ["Founder"], 20_000)).rejects.toThrow("company");
    expect(requests).toHaveLength(1);
    expect(stored.size).toBe(0);
  });

  test("a record under another name is never offered as the company", async () => {
    answers = [[company(NAMESAKE, "Novaplan", "https://getnovaplan.com", "FP&A")]];
    picked = 0;
    expect(await findSignalCompanyPeople(event, ["Founder"], 20_000)).toEqual([]);
    expect(prompts).toHaveLength(0);
  });

  test("a company listed under a longer or shorter form of its name is put to the model", async () => {
    for (const [news, listed] of [["Scale", "ScaleAI"], ["Acme Robotics", "Acme"]]) {
      stored.clear();
      prompts.length = 0;
      answers = [[company(ORG, listed, "https://listed.example", "FP&A")], [person("current", [{ title: "Founder", companyId: ORG }])]];
      picked = 0;
      const named = { ...event, company: { ...event.company!, name: news } };
      expect(await findSignalCompanyPeople(named, ["Founder"], 20_000)).toHaveLength(1);
      expect(prompts).toHaveLength(1);
    }
  });

  test("the website proves a company that writes its name differently", async () => {
    // The news says TravelPerk and links to perk.com. By name alone its record
    // was thrown out, and "no match" was then stored for 30 days.
    answers = [
      [company(NAMESAKE, "Perkins Travel", "https://perkins.example"), company(ORG, "Perk", "https://www.perk.com")],
      [person("current", [{ title: "Founder", companyId: ORG }])],
    ];
    const renamed = { ...event, company: { name: "TravelPerk", website: "https://perk.com/news", description: "" } };
    expect(await findSignalCompanyPeople(renamed, ["Founder"], 20_000)).toHaveLength(1);
    expect(prompts).toHaveLength(0);
  });

  test("a company nothing could prove costs no search at all", async () => {
    const unknown = { ...event, company: { name: "Aleph", website: "", description: "" } };
    expect(await findSignalCompanyPeople(unknown, ["Founder"], 20_000)).toEqual([]);
    expect(requests).toHaveLength(0);
  });

  test("the titles past the fourth get their day", async () => {
    // Only the first four were ever asked for, at every company.
    const titles = ["CEO", "CTO", "CFO", "CMO", "Head of Sales", "Head of Growth"];
    const asked = [];
    for (const day of [0, 1, 2]) {
      stored.clear();
      requests = [];
      answers = [[company(ORG, "Aleph", "https://getaleph.com", "FP&A")], []];
      picked = 0;
      await findSignalCompanyPeople(event, titles, day);
      asked.push(String(requests[1].query));
    }
    for (const title of titles) expect(asked.some((query) => query.includes(title))).toBe(true);
    expect(asked[0]).toContain("CEO, CTO, CFO, CMO at Aleph");
  });

  test("a second agent asking about the same company reuses the answers", async () => {
    answers = [[company(ORG, "Aleph", "https://getaleph.com", "FP&A")], [person("current", [{ title: "Founder", companyId: ORG }])]];
    picked = 0;
    await findSignalCompanyPeople(event, ["Founder"], 20_000);
    const again = await findSignalCompanyPeople(event, ["Founder"], 20_000);
    expect(again).toHaveLength(1);
    expect(requests).toHaveLength(2);
  });
});

describe("findSignalEvents", () => {
  const search = {
    trigger: "funding" as const,
    query: "B2B company raises funding round",
    days: 14,
    subject: "B2B",
    round: 0,
    category: "news" as const,
  };

  test("a day's search is paid for once, however many runs ask it", async () => {
    answers = [[{ url: "https://news.example.com/a", title: "Acme raises", publishedDate: new Date().toISOString(), text: "" }]];
    kept = [{ index: 0, company: "Acme", amount: "$2M" }];
    const first = await findSignalEvents(search, [], 20_000);
    const second = await findSignalEvents(search, [], 20_000);
    expect(first.map((item) => item.text)).toEqual(["Acme raised $2M"]);
    expect(second).toEqual(first);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ category: "news", numResults: 10 });
  });

  test("future and expired articles cannot displace today's verified funding report", async () => {
    answers = [[-1, 15, 1].map((days) => ({
      url: `https://news.example.com/${days}`,
      publishedDate: new Date(Date.now() - days * 86_400_000).toISOString(),
      text: "Acme raised a seed round.",
    }))];
    kept = [{ index: 0, company: "Acme", evidence: ["Acme raised a seed round."] }];
    const found = await findSignalEvents(search, [], 20_000);
    expect(found.map((event) => event.url)).toEqual(["https://news.example.com/1"]);
  });

  test("a commenter's words are never read or quoted as the author's", async () => {
    // The quote goes into a message to the author as their own words.
    const comment = "We desperately need a new sales tool";
    answers = [["## Comments (4 shown of 90 reported)", "## Comments", "## Engagement"].map((heading, index) => ({
      url: `https://www.linkedin.com/posts/sam-${index}_new-role`,
      publishedDate: new Date().toISOString(),
      text: `**Sam Rivera**: Head of Sales.\n\n---\n\nI joined Acme to build outbound.\n\n${heading}\n\n**Kim Lee**\n> ${comment}`,
    }))];
    kept = [0, 1, 2].map((index) => ({ index, evidence: [comment, "I joined Acme to build outbound."] }));
    const found = await findSignalEvents({ ...search, trigger: "new_job" }, [], 20_000);
    expect(found).toHaveLength(3);
    expect(JSON.stringify([found, prompts])).not.toContain(comment);
    expect(found[0].evidence).toEqual(["I joined Acme to build outbound."]);
  });

  describe("who wrote a post", () => {
    const pagePost = (slug: string, author: string) => ({
      url: `https://www.linkedin.com/posts/${slug}_outreach-activity-1`,
      author,
      publishedDate: new Date().toISOString(),
      text: `# ${author}\u2019s Post\n\n${author}\n\n1d\n\nOur cold email replies fell by half this year.\n\nKim Lee 4h\n\nSame here`,
    });
    const profile = (slug: string, headline: string, title: string, location: string) => ({
      url: `https://www.linkedin.com/in/${slug}/`,
      text: `# Name\n\n${headline}\n\n${location} (US)`,
      entities: [{ type: "person", properties: { location, workHistory: [
        { title: "Old job", dates: { to: "2024-01-01" }, company: { name: "Before" } },
        { title, dates: { to: null }, company: { name: "Acme" } },
      ] } }],
    });
    const topic = { ...search, trigger: "topic_post" as const, category: undefined, results: 25 };

    test("a page without a headline still gives a person, with the job and place that decide whether they fit", async () => {
      // Without a place each of them would cost a LinkedIn profile view, and
      // about half live outside the places an agent asks for.
      answers = [
        [pagePost("sam-rivera", "Sam Rivera"), pagePost("acme-page", "Acme Page")],
        // A company page has no profile, so the index does not answer for it.
        [profile("sam-rivera", "I fill calendars", "Head of Sales", "Boston, Massachusetts, United States")],
      ];
      kept = [{ index: 0, evidence: ["Our cold email replies fell by half this year."] }];
      const found = await findSignalEvents(topic, [], 20_000);
      expect(found.map((item) => item.person)).toEqual([{
        name: "Sam Rivera", title: "Head of Sales", headline: "I fill calendars", company: "Acme",
        location: "Boston, Massachusetts, United States", linkedInUrl: "https://www.linkedin.com/in/sam-rivera/",
      }]);
      expect(requests[0]).toMatchObject({ numResults: 25 });
      // The model is neither shown nor paid for the company page.
      expect(prompts[0]).not.toContain("Acme Page");
      expect(prompts[0]).not.toContain("Same here");
    });

    test("an announced job is not replaced by the old one the index still lists", async () => {
      answers = [[pagePost("sam-rivera", "Sam Rivera")], [profile("sam-rivera", "Rep at Before", "Sales Rep", "Boston")]];
      kept = [{ index: 0, role: "Head of Sales", company: "Newco", evidence: [] }];
      const [found] = await findSignalEvents({ ...topic, trigger: "new_job" }, [], 20_000);
      expect(found.person).toMatchObject({ title: "Head of Sales", company: "Newco", location: "Boston" });
    });

    test("when the authors cannot be looked up the day is asked again, not stored as empty", async () => {
      let calls = 0;
      globalThis.fetch = (async () => ++calls === 1
        ? Response.json({ results: [pagePost("sam-rivera", "Sam Rivera")] })
        : new Response("no", { status: 500 })) as unknown as typeof fetch;
      await expect(findSignalEvents(topic, [], 20_000)).rejects.toThrow("status 500");
      expect(stored.size).toBe(0);
    });
  });

  test("a failed search is an error, not an empty day", async () => {
    globalThis.fetch = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    await expect(findSignalEvents(search, [], 20_000)).rejects.toThrow("status 500");
  });

  test("a malformed search response is retried on the next run, a valid empty result is cached", async () => {
    answers = [{}, []];
    await expect(findSignalEvents(search, [], 20_000)).rejects.toThrow("results");
    expect(stored.size).toBe(0);
    expect(await findSignalEvents(search, [], 20_000)).toEqual([]);
    expect(await findSignalEvents(search, [], 20_000)).toEqual([]);
    expect(requests).toHaveLength(2);
  });

  test("an invalid extraction must not be cached as a day without events", async () => {
    answers = [[{ url: "https://news.example.com/a", publishedDate: new Date().toISOString(), text: "Acme raised $2M." }]];
    kept = null;
    await expect(findSignalEvents(search, [], 20_000)).rejects.toThrow("signal");
    expect(stored.size).toBe(0);
  });

  test("without a search key it says so instead of finding nothing", async () => {
    delete process.env.EXA_API_KEY;
    await expect(findSignalEvents(search, [], 20_000)).rejects.toThrow("EXA_API_KEY");
  });
});
