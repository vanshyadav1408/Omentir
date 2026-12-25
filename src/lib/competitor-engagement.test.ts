import { describe, expect, test } from "bun:test";
import {
  buildStealPostSearchQueries,
  engagementLeadReason,
  engagementSignalWeight,
  isStealWorthyComment,
  isUnscopedKeywordPostEngagement,
  OWN_POST_SOURCE,
  scoreStealPostRelevance,
  selectStealPosts,
} from "./competitor-engagement";

describe("comments worth keeping", () => {
  test("a buyer can ask in two words, so length never rules out a question", () => {
    expect(isStealWorthyComment("How much?")).toBe(true);
    expect(isStealWorthyComment("Demo please")).toBe(true);
  });

  test("long praise is not interest in buying, and each one kept costs a profile view", () => {
    expect(
      isStealWorthyComment("So proud of everyone who made this happen, what a journey it has been for all of us here"),
    ).toBe(false);
  });

  test("a question in another script is still a question", () => {
    expect(isStealWorthyComment("料金はいくらですか？")).toBe(true);
  });

  // Buyers also state what they want, and a competitor's unhappy customers what
  // went wrong. No list of words covers that in every language.
  test("wishes and complaints count without a question mark, in any language", () => {
    for (const text of [
      "Interested",
      "Sign me up, we have waited for something like this for months",
      "Tried your tool last year, too many bugs and we left after two months",
      "Ich bin sehr interessiert, bitte melden Sie sich bei mir mit mehr Informationen",
      "とても興味があります。詳細を教えていただけますと幸いです。",
    ]) expect(isStealWorthyComment(text)).toBe(true);
  });

  test("a short product word counts as a word, not as letters inside another one", () => {
    expect(isStealWorthyComment("We moved our whole team to one CRM last year", ["crm"])).toBe(true);
    expect(isStealWorthyComment("Great to see enterprise teams on stage today", ["erp"])).toBe(false);
  });
});

describe("posts worth reading", () => {
  test("hiring news is noise, except for a seller of hiring software", () => {
    expect(scoreStealPostRelevance("We are hiring three engineers this month", ["cold email"])).toBeLessThan(0);
    expect(scoreStealPostRelevance("Hiring is broken. How we cut time to hire", ["hiring"])).toBeGreaterThan(0);
    // Under a job advert only job seekers write, whatever the reader sells.
    for (const advert of ["We're hiring an account executive in Berlin", "Hiring: customer success lead", "#hiring Senior engineer, Lisbon"]) {
      expect(scoreStealPostRelevance(advert, ["hiring", "hiring software"])).toBeLessThan(0);
    }
  });

  test("product words of two or three characters count in Chinese and Japanese", () => {
    expect(scoreStealPostRelevance("如何管理发票：五个步骤", ["发票"])).toBeGreaterThan(0);
    expect(scoreStealPostRelevance("請求書の処理を速くする方法", ["請求書"])).toBeGreaterThan(0);
  });

  test("a post known to be old is not read because nothing newer exists: its comments are thrown away", () => {
    const old = { text: "cold email playbook", at: "2026-09-01T00:00:00Z" };
    const undated = { text: "cold email demo", at: "" };
    const select = (posts: Array<typeof old>) =>
      selectStealPosts(posts, {
        getText: (post) => post.text,
        getCreatedAt: (post) => post.at || undefined,
        keywords: ["cold email"],
        limit: 5,
        now: Date.parse("2026-12-24T00:00:00Z"),
      });
    expect(select([old])).toEqual([]);
    expect(select([old, undated])).toEqual([undated]);
  });

  test("every competitor is searched once before any is searched twice, with room left for the product", () => {
    const queries = buildStealPostSearchQueries({
      competitorLabels: ["acme", "beta", "gamma", "delta", "omega", "12345678"],
      productKeywords: ["cold email", "outreach"],
      limit: 10,
    });
    expect(queries.slice(0, 5)).toEqual(["acme", "beta", "gamma", "delta", "omega"]);
    expect(queries).toContain("cold email");
    expect(queries).toContain("outreach");
    expect(queries.some((query) => query.includes("12345678"))).toBe(false);
    expect(queries.length).toBe(10);
  });
});

describe("whose post it was", () => {
  const weight = (signalSource: string) => engagementSignalWeight({ signalType: "post_comment", signalSource });

  test("a comment under a competitor's staff post or the user's own post ranks like one under the competitor's page", () => {
    expect(weight("employee Jane Doe @ acme")).toBe(weight("competitor acme"));
    expect(weight(OWN_POST_SOURCE)).toBe(weight("competitor acme"));
    expect(weight('LinkedIn keyword "crm"')).toBe(0);
  });

  test("those commenters are not dropped as keyword noise", () => {
    expect(
      isUnscopedKeywordPostEngagement([{ signalType: "post_comment", signalSource: "employee Jane Doe @ acme" }]),
    ).toBe(false);
  });

  test("the reason on the lead says it was the user's own post", () => {
    expect(engagementLeadReason(OWN_POST_SOURCE, "comment")).toBe("Commented on your post");
    expect(engagementLeadReason(OWN_POST_SOURCE, "reaction")).toBe("Liked your post");
  });
});
