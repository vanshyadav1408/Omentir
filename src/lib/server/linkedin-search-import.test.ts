import { afterAll, expect, mock, test } from "bun:test";
import type { LinkedInSearchOutcome } from "./linkedin";

mock.module("server-only", () => ({}));
const data = await import("./data");
mock.module("./data", () => ({ ...data, getLinkedInAccount: async () => ({ id: "account", accountId: "own_x" }) }));
let answer: { people: number } & LinkedInSearchOutcome;
const linkedin = await import("./linkedin");
mock.module("./linkedin", () => ({
  ...linkedin,
  searchLinkedInProfilesByUrl: async (input: { outcome?: LinkedInSearchOutcome }) => {
    Object.assign(input.outcome!, { shown: answer.shown, ended: answer.ended });
    return Array.from({ length: answer.people }, (_, index) => ({
      name: `Person ${index}`, title: "Founder", company: "Acme", location: "", linkedInUrl: `https://www.linkedin.com/in/person-${index}`,
    }));
  },
}));
afterAll(() => mock.restore());
const { findLinkedInSearchLeads } = await import("./workspace-actions");
const search = (people: number, ended: boolean) => {
  answer = { people, shown: people, ended };
  return findLinkedInSearchLeads("ws", "https://www.linkedin.com/search/results/people/?keywords=founder");
};

test("a search LinkedIn stopped halfway is not passed off as the whole list", async () => {
  // Page 3 of a list failed, 20 people were imported, and nobody heard that
  // the rest was missing.
  expect(await search(20, false)).toMatchObject({ count: 20, incomplete: true });
  expect(await search(20, true)).toMatchObject({ count: 20, incomplete: false });
  // 100 is all one import takes, so there is nothing to explain.
  expect(await search(100, false)).toMatchObject({ count: 100, incomplete: false });
});
