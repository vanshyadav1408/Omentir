import { afterAll, beforeEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import type { Agent } from "./types";

mock.module("server-only", () => ({}));

// The model names are read when ./ai loads.
process.env.GEMINI_MODEL = "search-model";
process.env.GEMINI_API_KEY = "test-key";
process.env.CLAUDE_MODEL = "writer-model";
process.env.ANTHROPIC_API_KEY = "test-key";

const documents = new Map<string, Record<string, unknown>>();
mock.module("./firebase", () => ({
  getServiceAccount: () => null,
  getDb: () => ({
    collection: () => ({
      doc: (key: string) => ({
        get: async () => ({ data: () => documents.get(key) }),
        set: async (value: Record<string, unknown>) => { documents.set(key, value); },
      }),
    }),
  }),
}));

// Every call here is one billed web search.
let searchAnswer: () => Promise<{ text: string }>;
const webSearch = mock(async () => searchAnswer());
mock.module("@google/genai", () => ({
  GoogleGenAI: class {
    models = { generateContent: webSearch };
  },
  ThinkingLevel: { LOW: "LOW" },
}));

// A Claude that would happily "recall" a person if anyone asked it to.
const realAnthropic = await import("@anthropic-ai/sdk");
const askClaude = mock(async () => ({
  content: [
    {
      type: "text",
      text: JSON.stringify({
        leads: [
          {
            name: "Recalled Person",
            title: "Head of Sales",
            company: "Somewhere",
            location: "Berlin",
            linkedInUrl: "https://www.linkedin.com/in/recalled-person",
          },
        ],
      }),
    },
  ],
  stop_reason: "end_turn",
}));
class FakeAnthropic extends realAnthropic.default {
  constructor(options: ConstructorParameters<typeof realAnthropic.default>[0]) {
    super(options);
    (this as unknown as { messages: unknown }).messages = { create: askClaude };
  }
}
mock.module("@anthropic-ai/sdk", () => ({ ...realAnthropic, default: FakeAnthropic }));

const { findGroundedAgentCandidates } = await import("./ai");

const DAY_MS = 24 * 60 * 60 * 1000;

const agent = {
  id: "agent",
  workspaceId: "workspace",
  prompt: "Heads of sales at logistics startups in Berlin",
  filters: { titles: ["Head of Sales"], industries: ["Logistics"], locations: ["Berlin"], keywords: [] },
} as unknown as Agent;

const found = {
  text: JSON.stringify({
    leads: [
      {
        name: "Ana Ruiz",
        title: "Head of Sales",
        company: "Cargo One",
        location: "Berlin",
        linkedInUrl: "https://www.linkedin.com/in/ana-ruiz",
        evidence: "Listed as Head of Sales on the Cargo One team page.",
        evidenceUrl: "https://cargo.one/team",
      },
    ],
  }),
};

beforeEach(() => {
  documents.clear();
  webSearch.mockClear();
  askClaude.mockClear();
  setSystemTime();
  searchAnswer = async () => found;
});

afterAll(() => {
  setSystemTime();
  mock.restore();
});

describe("web search for an agent's people", () => {
  // The same request finds mostly the same people from one day to the next,
  // and each search is billed. It ran on every discovery day: 19 of 9,752 new
  // leads in a month came from it.
  test("one request is searched once a week, however many discovery runs happen in that week", async () => {
    const start = Date.now();
    expect(await findGroundedAgentCandidates(agent, 15)).toHaveLength(1);
    setSystemTime(new Date(start + 1 * DAY_MS));
    expect(await findGroundedAgentCandidates(agent, 15)).toHaveLength(1);
    setSystemTime(new Date(start + 6 * DAY_MS));
    expect(await findGroundedAgentCandidates(agent, 15)).toHaveLength(1);
    expect(webSearch).toHaveBeenCalledTimes(1);

    setSystemTime(new Date(start + 8 * DAY_MS));
    await findGroundedAgentCandidates(agent, 15);
    expect(webSearch).toHaveBeenCalledTimes(2);
  });

  // A narrow request that matches nobody used to search again on each of the
  // day's four runs, because only non-empty answers were kept.
  test("a search that found nobody is remembered, so later runs do not pay for the same empty search", async () => {
    searchAnswer = async () => ({ text: '{"leads":[]}' });
    expect(await findGroundedAgentCandidates(agent, 15)).toEqual([]);
    expect(await findGroundedAgentCandidates(agent, 15)).toEqual([]);
    expect(webSearch).toHaveBeenCalledTimes(1);
  });

  test("a search that failed is not mistaken for nobody found: the next run searches again", async () => {
    searchAnswer = async () => { throw new Error("504 DEADLINE_EXCEEDED"); };
    expect(await findGroundedAgentCandidates(agent, 15)).toEqual([]);
    expect(documents.size).toBe(0);

    searchAnswer = async () => found;
    expect(await findGroundedAgentCandidates(agent, 15)).toHaveLength(1);
    expect(webSearch).toHaveBeenCalledTimes(2);
  });

  test("an answer that is not the requested JSON is not remembered as nobody found", async () => {
    searchAnswer = async () => ({ text: "I could not complete the search." });
    expect(await findGroundedAgentCandidates(agent, 15)).toEqual([]);
    expect(documents.size).toBe(0);

    searchAnswer = async () => found;
    expect(await findGroundedAgentCandidates(agent, 15)).toHaveLength(1);
  });

  test("editing the agent's request searches again at once instead of waiting out the week", async () => {
    await findGroundedAgentCandidates(agent, 15);
    await findGroundedAgentCandidates({ ...agent, prompt: "Heads of sales at fintech startups in Paris" }, 15);
    expect(webSearch).toHaveBeenCalledTimes(2);
  });

  // A model asked to recall real people and their profile URLs without a
  // search can only guess. Each guess then costs one of the account's 75 daily
  // LinkedIn profile views to disprove, and it produced no candidate in 90 days.
  test("when the search finds nobody, no model is asked to recall people from memory", async () => {
    searchAnswer = async () => ({ text: '{"leads":[]}' });
    expect(await findGroundedAgentCandidates(agent, 15)).toEqual([]);
    expect(askClaude).not.toHaveBeenCalled();

    searchAnswer = async () => { throw new Error("504 DEADLINE_EXCEEDED"); };
    expect(
      await findGroundedAgentCandidates({ ...agent, prompt: "Another request" }, 15),
    ).toEqual([]);
    expect(askClaude).not.toHaveBeenCalled();
  });
});
