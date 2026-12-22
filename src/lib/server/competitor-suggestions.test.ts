import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type { ProductProfile } from "./types";

mock.module("server-only", () => ({}));
let competitors: Array<{ name: string; website: string }> = [];
mock.module("./ai", () => ({ findCompetitors: async () => competitors }));

const { suggestCompetitorPages } = await import("./competitor-suggestions");

const realFetch = globalThis.fetch;
const realKey = process.env.EXA_API_KEY;
const profile = { websiteUrl: "https://acme.com", description: "Outreach tool" } as ProductProfile;
let answers: Array<Response | (() => Response)> = [];
let calls = 0;

function page(slug: string, site: string) {
  return Response.json({
    results: [
      {
        url: `https://www.linkedin.com/company/${slug}`,
        text: `- Homepage: ${site}\n- Linkedin Followers: 5,000`,
      },
    ],
  });
}

beforeEach(() => {
  process.env.EXA_API_KEY = "test";
  calls = 0;
  globalThis.fetch = (async () => {
    const answer = answers[calls++];
    return typeof answer === "function" ? answer() : answer;
  }) as unknown as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  if (realKey === undefined) delete process.env.EXA_API_KEY;
  else process.env.EXA_API_KEY = realKey;
});

describe("suggestCompetitorPages", () => {
  test("never suggests the customer's own page, or the agent would message their own audience", async () => {
    competitors = [
      { name: "Acme", website: "https://www.acme.com" },
      { name: "Rival", website: "https://rival.com" },
    ];
    answers = [page("rival", "rival.com")];
    expect((await suggestCompetitorPages(profile)).map((item) => item.url)).toEqual([
      "https://www.linkedin.com/company/rival",
    ]);
    expect(calls).toBe(1);
  });

  test("a busy search provider is tried again instead of silently losing that competitor", async () => {
    competitors = [{ name: "Rival", website: "https://rival.com" }];
    answers = [new Response("busy", { status: 429 }), page("rival", "rival.com")];
    expect((await suggestCompetitorPages(profile)).map((item) => item.url)).toEqual([
      "https://www.linkedin.com/company/rival",
    ]);
  });

  test("two names that lead to one page show up once, so nobody ticks the same company twice", async () => {
    competitors = [
      { name: "Rival", website: "https://rival.com" },
      { name: "Rival App", website: "https://app.rival.com" },
    ];
    answers = [page("rival", "rival.com"), page("rival", "rival.com")];
    expect(await suggestCompetitorPages(profile)).toHaveLength(1);
  });

  test("an outage is reported as an outage, not as 'you have no competitors'", async () => {
    competitors = [{ name: "Rival", website: "https://rival.com" }];
    answers = [new Response("down", { status: 500 })];
    await expect(suggestCompetitorPages(profile)).rejects.toThrow("Could not look up competitor pages");
  });

  test("returns nothing when no page can be proven, so the user is asked instead of shown a guess", async () => {
    competitors = [{ name: "Rival", website: "https://rival.com" }];
    answers = [page("rival", "someone-else.com")];
    expect(await suggestCompetitorPages(profile)).toEqual([]);
  });

  test("without a product description there is nothing to compare, so it asks for one", async () => {
    await expect(suggestCompetitorPages({ ...profile, description: " " })).rejects.toThrow("product description");
  });
});
