import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import type { Agent, Lead, ProductProfile } from "./types";

mock.module("server-only", () => ({}));
let quota = true;
let claimed = true;
const finished: boolean[] = [];
const parts: number[] = [];
mock.module("./data", () => ({
  consumeLeadCheck: async (_agent: unknown, _limit: number, part: number) => {
    parts.push(part);
    return quota;
  },
}));
mock.module("./workspace-lead-history", () => ({
  claimWorkspaceLead: async () => (claimed ? async (processed: boolean) => void finished.push(processed) : null),
}));

const asked: { state: Record<string, unknown> & { lead: Record<string, unknown> }; questions: object }[] = [];
let answer: () => Response;
const originalFetch = globalThis.fetch;
const originalKey = process.env.TYPESAFE_API_KEY;
process.env.TYPESAFE_API_KEY = "test";
globalThis.fetch = (async (_url, init) => {
  asked.push(JSON.parse(String(init?.body)));
  return answer();
}) as typeof fetch;
afterAll(() => {
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.TYPESAFE_API_KEY;
  else process.env.TYPESAFE_API_KEY = originalKey;
});

const { scoreLeadForProduct } = await import("./lead-qualification");

const agent = (change: Partial<Agent> = {}) => ({
  id: "agent", workspaceId: "ws", mode: "signals", prompt: "Founders of hotels",
  filters: { titles: ["Founder"], industries: ["Hospitality"], locations: ["Germany"], keywords: ["hotel"] },
  ...change,
}) as Agent;
const companyLine = (size: string) =>
  `Current company: Acme Hotels; LinkedIn industry: Hospitality; LinkedIn company size: ${size} employees`;
const lead = (experience: string[] = [], change: Partial<Lead> = {}): Partial<Lead> => ({
  name: "A", title: "Founder", company: "Acme Hotels", location: "Berlin", linkedInUrl: "https://linkedin.com/in/a",
  profileContext: { about: "", experience } as unknown as Lead["profileContext"], ...change,
});
const score = (person: Partial<Lead>, forAgent = agent(), profile: ProductProfile | null = null) =>
  scoreLeadForProduct(person, profile, forAgent, "UTC");

beforeEach(() => {
  quota = true;
  claimed = true;
  finished.length = 0;
  asked.length = 0;
  answer = () => Response.json({ answers: { fit: { type: "score", score: 4 }, company: { type: "choice", choice: "fits" } } });
});

test("a company size LinkedIn has no band for still finds people", async () => {
  // LinkedIn only says "11-50 employees". Asking for 10 to 60 refused everyone.
  const sized = agent({ prompt: "Founders of hotels with 10-60 employees" });
  expect(await score(lead([companyLine("11-50")]), sized)).toMatchObject({ fitScore: 100 });
  expect(await score(lead([companyLine("501-1000")]), sized)).toMatchObject({ fitScore: 40, unscored: "rule" });
  // No company page read, for example because the day's profile views are used up.
  expect(await score(lead(), sized)).toMatchObject({ fitScore: 100 });
  expect(asked).toHaveLength(2);
});

test("a company size does not apply to people from a competitor's comments", async () => {
  const steal = agent({ mode: "steal_customers", prompt: "Teams with 10-60 employees" });
  await score(lead([companyLine("501-1000")]), steal);
  expect(asked).toHaveLength(1);
});

test("the scorer sees the person's job and their company's facts", async () => {
  // The company line comes first and used to be sent as the current job.
  await score(lead([companyLine("11-50"), "General Manager | Acme Hotels | Berlin | 2021-04", "Chef | Other"]));
  expect(asked[0].state.lead).toMatchObject({
    currentRole: "General Manager | Acme Hotels | Berlin | 2021-04",
    companyFacts: companyLine("11-50"),
  });
});

test("the scorer reads who to leave out at the end of a description", async () => {
  const prompt = `${"Founders and owners of independent hotels and serviced apartments. ".repeat(5)}Exclude employees of global chains.`;
  expect(prompt.length).toBeGreaterThan(250);
  await score(lead(), agent({ prompt }));
  expect(asked[0].state.agent_request).toMatchObject({ prospect_definition: prompt, keywords: ["hotel"] });
});

test("an outage is not a verdict on the person", async () => {
  answer = () => new Response("no credit", { status: 402 });
  expect(await score(lead())).toMatchObject({ unscored: "unavailable" });
  // Released, so the next run may judge them.
  expect(finished).toEqual([false]);
});

test("a person this workspace already judged is not a rejection of this agent", async () => {
  claimed = false;
  expect(await score(lead())).toMatchObject({ unscored: "processed" });
  expect(asked).toHaveLength(0);
});

test("the daily filter limit stops the run and releases the person", async () => {
  quota = false;
  await expect(score(lead())).rejects.toThrow("no lead filter left");
  expect(finished).toEqual([false]);
});

test("an agent asks for no more checks than its part, or the first one of the day takes them all", async () => {
  await scoreLeadForProduct(lead(), null, agent(), "UTC", undefined, 10);
  expect(parts.at(-1)).toBe(10);
});

test("the job shown to the scorer is the one at the company shown", async () => {
  // A newer mentor seat, or the job someone just left, described another role.
  const jobs = ["Mentor | Startup Club | Berlin | 2026-09", "Founder | Acme Hotels | Berlin | 2019-01"];
  await score(lead([companyLine("11-50"), ...jobs]));
  expect(asked[0].state.lead.currentRole).toBe(jobs[1]);
  await score(lead(jobs, { company: "" }));
  expect(asked[1].state.lead.currentRole).toBe(jobs[0]);
});
