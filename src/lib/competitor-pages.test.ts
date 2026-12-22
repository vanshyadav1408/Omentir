import { describe, expect, test } from "bun:test";
import { sameLinkedInPage, verifiedCompetitorPage } from "./competitor-pages";

// Real page shapes, trimmed. Watching the wrong page fills a customer's agent
// with leads from an unrelated business, so every rule here errs toward "".
const linkedInText = (site: string, followers: string) =>
  `# Page\n\n### Skopje, North Macedonia ${followers} followers\n\n## About us\n\nWebsite ${site}\n\nIndustry Software`;
const recordText = (site: string, followers: string) =>
  `# Page\n\n- Founded Year: 2012\n- Homepage: ${site}\n- Linkedin Followers: ${followers}\n`;

describe("verifiedCompetitorPage", () => {
  test("accepts a page that states the competitor's website, in either page format", () => {
    expect(
      verifiedCompetitorPage("https://heyreach.io", [
        { url: "https://www.linkedin.com/company/heyreachio/", text: linkedInText("https://heyreach.io/", "9,469") },
      ]),
    ).toBe("https://www.linkedin.com/company/heyreachio");
    expect(
      verifiedCompetitorPage("www.klaviyo.com", [
        { url: "https://linkedin.com/company/klaviyo", text: recordText("klaviyo.com", "185,244") },
      ]),
    ).toBe("https://www.linkedin.com/company/klaviyo");
  });

  test("rejects a same-name page from another business, because the name is what the guess got right", () => {
    expect(
      verifiedCompetitorPage("https://skylead.io", [
        { url: "https://www.linkedin.com/company/skylead", text: recordText("skylead-aviation.be", "4,000") },
      ]),
    ).toBe("");
  });

  test("a page that only mentions the competitor's website is not the competitor's page", () => {
    expect(
      verifiedCompetitorPage("https://heyreach.io", [
        {
          url: "https://www.linkedin.com/company/partner-agency",
          text: `We are certified on https://heyreach.io and love it.\n\n${linkedInText("https://partner.agency", "9,000")}`,
        },
      ]),
    ).toBe("");
  });

  test("picks the followed page over lookalikes and drops pages nobody follows, since no followers means no comments", () => {
    const lookalike = { url: "https://www.linkedin.com/company/howitzer", text: recordText("heyreach.io", "350") };
    const real = { url: "https://www.linkedin.com/company/heyreachio", text: linkedInText("https://heyreach.io/", "9,469") };
    expect(verifiedCompetitorPage("heyreach.io", [lookalike, real])).toBe("https://www.linkedin.com/company/heyreachio");
    expect(
      verifiedCompetitorPage("dripify.com", [
        { url: "https://www.linkedin.com/company/dripify", text: recordText("dripify.com", "172") },
      ]),
    ).toBe("");
  });

  test("only company pages count, never people, posts or other sites", () => {
    const text = linkedInText("https://acme.com", "5,000");
    for (const url of [
      "https://www.linkedin.com/in/acme-founder",
      "https://www.linkedin.com/posts/acme_hello",
      "https://notlinkedin.com/company/acme",
    ]) {
      expect(verifiedCompetitorPage("acme.com", [{ url, text }])).toBe("");
    }
    expect(verifiedCompetitorPage("", [{ url: "https://www.linkedin.com/company/acme", text }])).toBe("");
  });
});

describe("sameLinkedInPage", () => {
  test("a page the user already pasted is not added a second time", () => {
    const page = "https://www.linkedin.com/company/lemlist";
    expect(sameLinkedInPage("linkedin.com/company/Lemlist/", page)).toBe(true);
    expect(sameLinkedInPage("https://fr.linkedin.com/company/lemlist/posts/?feedView=all", page)).toBe(true);
    expect(sameLinkedInPage("https://linkedin.com/company/waalaxy", page)).toBe(false);
  });
});
