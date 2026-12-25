import { describe, expect, test } from "bun:test";
import {
  linkedInSource,
  mergeCompetitors,
  sameLinkedInPage,
  verifiedCompetitorPage,
  type CompanyPageResult,
} from "./competitor-pages";

// Real page shapes, trimmed. Watching the wrong page fills a customer's agent
// with leads from an unrelated business, so every rule here errs toward "".
const linkedInText = (site: string, followers: string) =>
  `# Page\n\n### Skopje, North Macedonia ${followers} followers\n\n## About us\n\nWebsite ${site}\n\nIndustry Software`;
const recordText = (site: string, followers: string) =>
  `# Page\n\n- Founded Year: 2012\n- Homepage: ${site}\n- Linkedin Followers: ${followers}\n`;

const pageFor = (website: string, results: CompanyPageResult[], name = website) =>
  verifiedCompetitorPage({ name, website }, results)?.url ?? "";

describe("verifiedCompetitorPage", () => {
  test("accepts a page that states the competitor's website, in either page format", () => {
    expect(
      pageFor("https://heyreach.io", [
        { url: "https://www.linkedin.com/company/heyreachio/", text: linkedInText("https://heyreach.io/", "9,469") },
      ]),
    ).toBe("https://www.linkedin.com/company/heyreachio");
    expect(
      pageFor("www.klaviyo.com", [
        { url: "https://linkedin.com/company/klaviyo", text: recordText("klaviyo.com", "185,244") },
      ]),
    ).toBe("https://www.linkedin.com/company/klaviyo");
  });

  test("rejects a same-name page from another business, because the name is what the guess got right", () => {
    expect(
      pageFor("https://skylead.io", [
        { url: "https://www.linkedin.com/company/skylead", text: recordText("skylead-aviation.be", "4,000") },
      ]),
    ).toBe("");
  });

  test("a page that only mentions the competitor's website is not the competitor's page", () => {
    expect(
      pageFor("https://heyreach.io", [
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
    expect(pageFor("heyreach.io", [lookalike, real])).toBe("https://www.linkedin.com/company/heyreachio");
    expect(
      pageFor("dripify.com", [
        { url: "https://www.linkedin.com/company/dripify", text: recordText("dripify.com", "172") },
      ]),
    ).toBe("");
  });

  test("a more followed page that borrows the competitor's website loses to the page with its name", () => {
    // Real case: a reseller lists SalesRobot's website and has more followers.
    const reseller = {
      url: "https://linkedin.com/company/social-selling-xperts",
      title: "social selling agency",
      text: recordText("salesrobot.co", "910"),
    };
    const real = {
      url: "https://www.linkedin.com/company/salesrobot1",
      title: "SalesRobot",
      text: linkedInText("www.salesrobot.co", "346"),
    };
    expect(pageFor("https://salesrobot.co", [reseller, real], "SalesRobot")).toBe(
      "https://www.linkedin.com/company/salesrobot1",
    );
    expect(pageFor("https://salesrobot.co", [reseller], "SalesRobot")).toBe("");
  });

  test("a product owned by a bigger company gets its own page, not the owner's", () => {
    const owner = { url: "https://linkedin.com/company/fourth", title: "fourth", text: recordText("fourth.com", "29,561") };
    const product = {
      url: "https://www.linkedin.com/company/hotschedulesnowpoweredbyfourth",
      title: "HotSchedules | LinkedIn",
      text: recordText("fourth.com/product/hotschedules", "11,064"),
    };
    expect(pageFor("https://www.fourth.com", [owner, product], "HotSchedules (Fourth)")).toBe(product.url);
  });

  test("only company pages count, never people, posts or other sites", () => {
    const text = linkedInText("https://acme.com", "5,000");
    for (const url of [
      "https://www.linkedin.com/in/acme-founder",
      "https://www.linkedin.com/posts/acme_hello",
      "https://notlinkedin.com/company/acme",
    ]) {
      expect(pageFor("acme.com", [{ url, text }])).toBe("");
    }
    expect(pageFor("", [{ url: "https://www.linkedin.com/company/acme", text }])).toBe("");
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

describe("what the user picks from", () => {
  const logo = "https://media.licdn.com/dms/image/v2/abc/logo?e=1&t=x";
  const found = (image: string) =>
    verifiedCompetitorPage({ name: "HeyReach", website: "https://www.heyreach.io/" }, [
      { url: "https://www.linkedin.com/company/heyreachio/", text: linkedInText("https://heyreach.io/", "9,469"), image },
    ])!;

  test("a competitor comes with what someone needs to recognise it without opening the page", () => {
    expect(found(logo)).toEqual({
      name: "HeyReach",
      url: "https://www.linkedin.com/company/heyreachio",
      website: "heyreach.io",
      followers: 9469,
      logoUrl: logo,
    });
  });

  test("a logo hosted anywhere but LinkedIn is dropped, since the user's browser would load it", () => {
    expect(found("https://tracker.example/pixel.gif").logoUrl).toBe("");
  });

  test("a saved agent keeps its exact address when the search finds the same company", () => {
    const saved = { ...linkedInSource("linkedin.com/company/HeyReachio/")!, url: "linkedin.com/company/HeyReachio/" };
    const other = { ...found(logo), name: "Expandi", url: "https://www.linkedin.com/company/expandifamily" };
    const merged = mergeCompetitors([saved], [found(logo), other]);
    // Changing the address would silently untick a competitor already chosen.
    expect(merged.map((item) => item.url)).toEqual([saved.url, other.url]);
    expect(merged[0]).toMatchObject({ name: "HeyReach", followers: 9469 });
  });
});

describe("linkedInSource", () => {
  test("tells companies from people, because each is scanned differently", () => {
    expect(linkedInSource("fr.linkedin.com/company/acme-labs/posts/?x=1")).toMatchObject({
      kind: "company",
      name: "Acme Labs",
      url: "https://www.linkedin.com/company/acme-labs",
    });
    expect(linkedInSource("https://www.linkedin.com/in/jane-doe")).toMatchObject({ kind: "profile", name: "Jane Doe" });
  });

  test("reads a page however its link was copied", () => {
    for (const value of [
      "https://www.linkedin.com/comm/company/acme?trk=email", "https://www.linkedin.com/sales/company/acme",
      "https://www.linkedin.com/Company/acme/", "https://www.linkedin.com/company/acme,",
      "https://www.linkedin.com/company/acme, https://www.linkedin.com/company/globex",
    ]) expect([value, linkedInSource(value)?.url]).toEqual([value, "https://www.linkedin.com/company/acme"]);
    expect(linkedInSource("https://www.linkedin.com/mwlite/in/jane-doe")?.kind).toBe("profile");
  });

  test("refuses text that would give the agent nothing to scan", () => {
    for (const value of ["acme", "https://acme.com", "https://linkedin.com/feed", "https://evil-linkedin.com/company/acme"]) {
      expect(linkedInSource(value)).toBeNull();
    }
  });
});
