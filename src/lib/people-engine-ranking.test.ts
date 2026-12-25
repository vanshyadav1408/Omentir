import { describe, expect, test } from "bun:test";
import { titleMatchPriority } from "./people-engine-ranking";

const titles = ["Marketing Manager", "Head of Sales", "VP Marketing"];

describe("titleMatchPriority", () => {
  // Profile views and lead filters run out every day. The order has to follow
  // how often each kind of match actually qualifies, or the budget is spent on
  // loose matches while exact ones wait in the queue.
  test("ranks an exact current title above a title buried in the headline, above scattered words, above a loose match", () => {
    const opens = titleMatchPriority("Marketing Manager at Jamba", titles);
    const contains = titleMatchPriority("Brand builder | Senior Marketing Manager", titles);
    const scattered = titleMatchPriority("Manager, Growth Marketing at DraftKings", titles);
    const loose = titleMatchPriority("Promotions and Events Management", titles);
    expect(opens).toBeGreaterThan(contains);
    expect(contains).toBeGreaterThan(scattered);
    expect(scattered).toBeGreaterThan(loose);
    expect(loose).toBe(0);
  });

  test("matches whole words only, so a longer word that contains a title does not count as that title", () => {
    expect(titleMatchPriority("Cofounders Club host", ["Founder"])).toBe(0);
    expect(titleMatchPriority("Founder, Acme", ["Founder"])).toBeGreaterThan(0);
  });

  test("ignores case and punctuation, because headlines write the same title many ways", () => {
    expect(titleMatchPriority("CO-FOUNDER & CEO | Acme", ["Co-Founder"])).toBe(
      titleMatchPriority("Co Founder at Acme", ["co-founder"]),
    );
  });

  test("does not require joining words, so the same role in another word order still outranks a loose match", () => {
    expect(titleMatchPriority("Sales Head, EMEA", titles)).toBeGreaterThan(0);
  });

  test("requires every real word of a title, so sharing one word with it earns nothing", () => {
    expect(titleMatchPriority("Marketing Intern", titles)).toBe(0);
  });

  test("ranks titles in other scripts too, so those agents do not view people in random order", () => {
    expect(titleMatchPriority("Директор по маркетингу, Acme", ["Директор по маркетингу"])).toBeGreaterThan(0);
  });

  test("adds nothing when the agent has no titles or the profile has no headline", () => {
    expect(titleMatchPriority("Marketing Manager", [])).toBe(0);
    expect(titleMatchPriority("", titles)).toBe(0);
  });
});
