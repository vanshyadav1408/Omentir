import { describe, expect, test } from "bun:test";
import {
  agentSignalTriggers,
  buildSignalEvents,
  buildSignalSearches,
  intentSignalForDrafting,
  intentSignalSetupError,
  classicAgentSignalSources,
  cleanIntentSignalTriggers,
  COMPANIES_PER_SEARCH,
  companyEventsForDay,
  couldBeSameCompany,
  JOB_BOARD_DOMAINS,
  leadHasSignal,
  leadSignalLabel,
  linkedInPostAuthor,
  linkedInPostText,
  linkedInProfileUrl,
  readLinkedInPost,
  signalAge,
  signalDay,
  type SignalSearchResult,
} from "./intent-signals";

const audience = {
  titles: ["Head of Sales", "VP Sales", "Founder"],
  industries: ["B2B SaaS", "Fintech"],
  locations: ["United States"],
  keywords: ["cold outreach"],
  hiringRoles: ["Sales Development Representative"],
};

function post(slug: string, byline: string, body: string, publishedDate = "2026-12-15T00:00:00.000Z"): SignalSearchResult {
  return {
    url: `https://www.linkedin.com/posts/${slug}_some-words-activity-7538-abcd`,
    title: "A post",
    author: "",
    publishedDate,
    text: `# A post | LinkedIn\n\n${byline}\n\n---\n\n${body}`,
  };
}

describe("which agents look for signals", () => {
  test("an agent saved before signals existed has none, so it keeps searching by title as before", () => {
    expect(agentSignalTriggers({ mode: "signals", signalSources: { } })).toEqual([]);
    expect(agentSignalTriggers({ mode: "signals" })).toEqual([]);
  });

  test("Steal Customers and outreach-only agents never run signals, whatever was stored on them", () => {
    const signalSources = { triggers: ["funding"] };
    expect(agentSignalTriggers({ mode: "steal_customers", signalSources })).toEqual([]);
    expect(agentSignalTriggers({ mode: "outreach", signalSources })).toEqual([]);
    expect(agentSignalTriggers({ mode: "signals", signalSources })).toEqual(["funding"]);
  });

  test("unknown and repeated signals from the API are dropped, not stored", () => {
    expect(cleanIntentSignalTriggers(["hiring", "website_visit", "funding", "hiring"])).toEqual(["funding", "hiring"]);
    expect(cleanIntentSignalTriggers("funding")).toEqual([]);
  });
});

describe("a signal that could only ever find nobody is refused at setup", () => {
  const complete = { triggers: [], hiringRoles: [], keywords: [], competitorUrls: [], founderUrls: [] };

  test("no signal ticked", () => {
    expect(intentSignalSetupError(complete)).toContain("at least one signal");
  });

  test("hiring needs a role, a topic needs words, competitors need a page", () => {
    expect(intentSignalSetupError({ ...complete, triggers: ["hiring"], hiringRoles: [" "] })).toContain("role");
    expect(intentSignalSetupError({ ...complete, triggers: ["topic_post"] })).toContain("topic");
    expect(intentSignalSetupError({ ...complete, triggers: ["competitor_engagement"] })).toContain("competitor");
  });

  test("funding and a new job need nothing more than the ICP", () => {
    expect(intentSignalSetupError({ ...complete, triggers: ["funding", "new_job"] })).toBe("");
    expect(
      intentSignalSetupError({ ...complete, triggers: ["competitor_engagement"], founderUrls: ["https://www.linkedin.com/in/someone"] }),
    ).toBe("");
  });
});

describe("the day's web searches", () => {
  test("a repeat run on the same day asks the same questions, so it reuses the stored answers instead of paying again", () => {
    const input = { ...audience, triggers: ["funding", "hiring", "new_job", "topic_post"] as const, daySlot: 20_000 };
    expect(buildSignalSearches({ ...input, triggers: [...input.triggers] })).toEqual(
      buildSignalSearches({ ...input, triggers: [...input.triggers] }),
    );
  });

  test("the next day moves on through a long list, so every title gets its turn", () => {
    const queries = (daySlot: number) =>
      buildSignalSearches({ ...audience, triggers: ["new_job"], daySlot }).map((search) => search.subject);
    expect(queries(0)).toEqual(["Head of Sales", "VP Sales"]);
    expect(queries(1)).toEqual(["VP Sales", "Founder"]);
    expect(queries(2)).toEqual(["Founder", "Head of Sales"]);
  });

  test("funding and hiring run one search a day, because each company found costs two more", () => {
    const searches = buildSignalSearches({ ...audience, triggers: ["funding", "hiring"], daySlot: 0 });
    expect(searches.map((search) => search.trigger)).toEqual(["funding", "hiring"]);
    expect(searches[0]).toMatchObject({ category: "news", query: "B2B SaaS company raises funding round, United States" });
    expect(searches[1].includeDomains).toEqual(JOB_BOARD_DOMAINS);
    expect(searches[1].query).toContain("Sales Development Representative");
  });

  test("funding still searches when the agent names no industry", () => {
    const [search] = buildSignalSearches({ ...audience, industries: [], triggers: ["funding"], daySlot: 3 });
    expect(search.query).toBe("B2B company raises funding round, United States");
  });

  test("every place, industry and role is asked about, in every combination", () => {
    // Only the first three places were ever searched, and lists of the same
    // length moved together, so an industry met the same places for ever.
    const places = ["Canada", "Germany", "France", "Spain"];
    const industries = ["SaaS", "Fintech", "Retail", "Health"];
    const roles = ["Sales Rep", "Account Manager"];
    const seen = new Set<string>();
    for (let daySlot = 20_000; daySlot < 20_000 + 32; daySlot += 1) {
      const input = { ...audience, industries, locations: places, hiringRoles: roles, daySlot };
      const [funding, hiring] = buildSignalSearches({ ...input, triggers: ["funding", "hiring"] });
      for (const industry of industries) {
        for (const place of places) {
          if (funding.query.includes(industry) && funding.query.includes(place)) seen.add(`funding ${industry} ${place}`);
          if (hiring.query.includes(industry) && hiring.query.includes(place)) seen.add(`hiring ${hiring.subject} ${industry} ${place}`);
        }
      }
      expect(places.filter((place) => funding.query.includes(place))).toHaveLength(3);
    }
    expect([...seen].filter((key) => key.startsWith("funding"))).toHaveLength(16);
    expect([...seen].filter((key) => key.startsWith("hiring"))).toHaveLength(32);
  });

  test("competitor engagement is read from LinkedIn, not searched on the web", () => {
    expect(buildSignalSearches({ ...audience, triggers: ["competitor_engagement"], daySlot: 0 })).toEqual([]);
  });
});

describe("who wrote a LinkedIn post", () => {
  test("a person's post gives their name, headline and profile address", () => {
    expect(linkedInPostAuthor(post("sam-rivera-12345678", "**Sam Rivera**: Head of Sales at Acme.", "Hello"))).toEqual({
      name: "Sam Rivera",
      headline: "Head of Sales at Acme",
      linkedInUrl: "https://www.linkedin.com/in/sam-rivera-12345678/",
    });
  });

  test("a company page's post has no person to write to", () => {
    expect(linkedInPostAuthor(post("acme-outreach", "**Acme Outreach**.", "The average reply rate"))).toBeNull();
  });

  test("anything that is not a LinkedIn post is refused", () => {
    const result = post("someone", "**Some One**: Founder.", "Hello");
    expect(linkedInPostAuthor({ ...result, url: "https://www.linkedin.com/in/someone" })).toBeNull();
    expect(linkedInPostAuthor({ ...result, url: "https://example.com/posts/someone_x" })).toBeNull();
    expect(linkedInPostAuthor({ ...result, url: "not a url" })).toBeNull();
  });
});

describe("the layouts a LinkedIn post comes back in", () => {
  const COMMENT = "We desperately need a new sales tool";
  // Until 2026-12-27 only the first layout was read. Most posts by people come
  // in the others, so agents that look for posts found nobody.
  test("a post shown as LinkedIn's own page, in any language, is its author's first block only", () => {
    for (const [heading, age] of [
      ["# Sam Rivera\u2019s Post", "5d Edited"],
      ["# Beitrag von Sam Rivera", "1 Tag"],
      ["# Sam Rivera\ub2d8\uc758 \uc5c5\ub370\uc774\ud2b8", "1\uc77c"],
      ["## Feed post", "1d \u2022"],
    ]) {
      const text = `A teaser | Sam Rivera | 9 comments\n\n${heading}\n\n \n\n Sam Rivera \n\n ${age} \n\nOur replies fell by half.\n\n Kim Lee 4d \n\n${COMMENT}\n\n Sam Rivera 3d \n\nThanks`;
      expect(readLinkedInPost({ author: "Sam Rivera", text })).toEqual({
        name: "Sam Rivera", headline: "", body: "Our replies fell by half.",
      });
    }
  });

  test("a page that shows the author's headline keeps it", () => {
    const text = "# Post\n\nSam Rivera\n\nHead of Sales at Acme\n\n2d\n\nOur replies fell by half.\n\nKim Lee 1d";
    expect(readLinkedInPost({ author: "Sam Rivera", text })).toMatchObject({ headline: "Head of Sales at Acme", body: "Our replies fell by half." });
  });

  test("a post with a title and no author is read without its reaction counts", () => {
    const text = "# A title \u00b7 2026-12-21T00:00:00+00:00\n\nOur replies\n\nfell by half.\n\n## Engagement\n\n- Reactions: 8";
    expect(readLinkedInPost({ author: "", text })).toEqual({ name: "", headline: "", body: "Our replies fell by half." });
  });

  test("a page nothing marks as the author's words gives none, so a commenter is never quoted", () => {
    expect(readLinkedInPost({ author: "Sam Rivera", text: `# Something\n\nKim Lee 4d\n\n${COMMENT}` }).body).toBe("");
    expect(readLinkedInPost({ author: "Sam Rivera", text: `Sam Rivera\n\nNo age here at all, just a line\n\nAnother one\n\n${COMMENT}` }).body).toBe("");
    // A divider inside the page does not make it the first layout.
    expect(readLinkedInPost({ author: "Sam Rivera", text: `Sam Rivera\n\n4d\n\nMine.\n\nKim Lee 4d\n\n--- ${COMMENT}` }).body).toBe("Mine.");
  });

  test("written back in one layout, the author and the words stay the same", () => {
    const text = linkedInPostText({ name: "Sam *Rivera*", headline: "Head of Sales\nat Acme", body: "Our replies fell." });
    expect(linkedInPostAuthor({ url: "https://www.linkedin.com/posts/sam_x", author: "", text })).toMatchObject({ name: "Sam Rivera", headline: "Head of Sales at Acme" });
    expect(readLinkedInPost({ author: "", text }).body).toBe("Our replies fell.");
  });
});

describe("events built from what the model read", () => {
  const article = (publishedDate: string): SignalSearchResult => ({
    url: `https://news.example.com/${publishedDate}`,
    title: "Funding news",
    author: "",
    publishedDate,
    text: "",
  });

  test("only verbatim source passages can support a need or appear in a draft", () => {
    const result = { ...article("2026-12-16"), text: "We will expand\n  our sales team." };
    const excerpt = "We will expand our sales team.";
    const [event] = buildSignalEvents({ trigger: "funding", subject: "B2B" }, [result], [
      { index: 0, company: "Acme", evidence: [excerpt, excerpt, "We need to buy outreach software."] },
    ]);
    expect(event.evidence).toEqual([excerpt]);
    const draft = intentSignalForDrafting({
      signalType: event.trigger, leadReason: event.text, intent: { evidence: excerpt },
    }, Date.now());
    expect(draft).toContain("Company source excerpt: " + excerpt);
    expect(draft).not.toContain("Their own words");
  });

  test("a raise reads as a plain fact with the amount and round when the article gives them", () => {
    const results = [article("2026-12-10T00:00:00.000Z"), article("2026-12-16T00:00:00.000Z"), article("2026-12-12T00:00:00.000Z")];
    const events = buildSignalEvents({ trigger: "funding", subject: "B2B SaaS" }, results, [
      { index: 0, company: "Rillet", amount: "$100M", round: "Series C", description: "AI-native ERP" },
      { index: 1, company: "Copley", amount: "$5M" },
      { index: 2, company: "Ajax", round: "Seed" },
    ]);
    // Newest first: the freshest news is the best reason to write.
    expect(events.map((event) => event.text)).toEqual([
      "Copley raised $5M",
      "Ajax raised a Seed round",
      "Rillet raised $100M in a Series C round",
    ]);
    expect(events[2].company).toEqual({ name: "Rillet", website: "", description: "AI-native ERP" });
  });

  test("an undated result is dropped: an old raise is not a reason to write today", () => {
    const events = buildSignalEvents({ trigger: "funding", subject: "B2B" }, [article("")], [{ index: 0, company: "Acme" }]);
    expect(events).toEqual([]);
  });

  test("a job post without a company or a role is dropped", () => {
    const results = [article("2026-12-10T00:00:00.000Z"), article("2026-12-11T00:00:00.000Z")];
    const events = buildSignalEvents({ trigger: "hiring", subject: "SDR" }, results, [
      { index: 0, company: "", role: "SDR" },
      { index: 1, company: "Perk", role: "" },
    ]);
    expect(events).toEqual([]);
  });

  test("two results about one company make one event, so its people are not found twice", () => {
    const results = [article("2026-12-10T00:00:00.000Z"), article("2026-12-11T00:00:00.000Z")];
    const events = buildSignalEvents({ trigger: "hiring", subject: "SDR" }, results, [
      { index: 0, company: "Perk", role: "SDR" },
      { index: 1, company: "Perk Inc.", role: "SDR - US" },
    ]);
    expect(events).toHaveLength(1);
    expect(events[0].url).toBe(results[1].url);
  });

  test("a headline cannot crowd out a verifiable report about the same company", () => {
    const text = "Acme raised a new seed round.";
    const results = [article("2026-12-16"), { ...article("2026-12-15"), text }];
    const events = buildSignalEvents({ trigger: "funding", subject: "B2B" }, results, [
      { index: 0, company: "Acme", evidence: [text] },
      { index: 1, company: "Acme Inc.", evidence: [text] },
    ]);
    expect(events.map((event) => event.url)).toEqual([results[1].url]);
    expect(events[0].evidence).toEqual([text]);
  });

  test("the latest post wins when search ranks an older post by the same author first", () => {
    const results = ["2026-12-10", "2026-12-15"].map((date) =>
      post("alan", "**Alan O**: Head of Sales.", "Our outbound plans for " + date, date));
    const events = buildSignalEvents({ trigger: "topic_post", subject: "outbound" }, results,
      [{ index: 0 }, { index: 1 }]);
    expect(events.map((event) => event.quote)).toEqual(["Our outbound plans for 2026-12-15"]);
  });

  test("a new job post becomes an event about its author, with their own words kept for the message", () => {
    const events = buildSignalEvents(
      { trigger: "new_job", subject: "Head of Sales" },
      [post("alan", "**Alan O**: Retail Partnerships Lead at ListAid.", "I have stepped into the role of Head of Sales at ListAid!")],
      [{ index: 0, role: "Head of Sales", company: "ListAid" }],
    );
    expect(events).toEqual([
      {
        trigger: "new_job",
        text: "Started a new role: Head of Sales at ListAid",
        quote: "I have stepped into the role of Head of Sales at ListAid!",
        url: "https://www.linkedin.com/posts/alan_some-words-activity-7538-abcd",
        observedAt: "2026-12-15T00:00:00.000Z",
        // The new job, not the headline: many people announce a job before they
        // change their profile, and by the old headline they were never found.
        person: {
          name: "Alan O", title: "Head of Sales", company: "ListAid", linkedInUrl: "https://www.linkedin.com/in/alan/",
          headline: "Retail Partnerships Lead at ListAid",
        },
      },
    ]);
  });

  test("a headline still about the old job is not offered as the new one", () => {
    const [event] = buildSignalEvents(
      { trigger: "new_job", subject: "Head of Sales" },
      [post("alan", "**Alan O**: Account Executive at Oldco.", "I have joined ListAid as Head of Sales!")],
      [{ index: 0, role: "Head of Sales", company: "ListAid" }],
    );
    expect(event.person).toMatchObject({ title: "Head of Sales", company: "ListAid" });
    expect(event.person).not.toHaveProperty("headline");

    // The same rank at the old company does not say what the new job is.
    const [rank] = buildSignalEvents(
      { trigger: "new_job", subject: "Head of Sales" },
      [post("alan", "**Alan O**: VP Sales at Oldco.", "I have joined ListAid as VP this week!")],
      [{ index: 0, role: "VP", company: "ListAid" }],
    );
    expect(rank.person).toMatchObject({ title: "VP", company: "ListAid" });
    expect(rank.person).not.toHaveProperty("headline");
  });

  test("a new job post that names no job falls back to the headline", () => {
    const [event] = buildSignalEvents(
      { trigger: "new_job", subject: "Head of Sales" },
      [post("alan", "**Alan O**: Head of Sales at ListAid.", "Some personal news: I have joined a great team!")],
      [{ index: 0 }],
    );
    expect(event.person).toEqual({ name: "Alan O", title: "Head of Sales at ListAid", linkedInUrl: "https://www.linkedin.com/in/alan/" });
  });

  test("a company page's post is never turned into a person, even when the model keeps it", () => {
    const events = buildSignalEvents(
      { trigger: "topic_post", subject: "cold outreach" },
      [post("cadivra", "**Cadivra**.", "Most cold email is failing")],
      [{ index: 0 }],
    );
    expect(events).toEqual([]);
  });

  test("a byline without a post body is never a quote from the author", () => {
    const byline = "**Sam Lee**: Looking for outbound software.";
    const result = post("sam", byline, "");
    const found = buildSignalEvents({ trigger: "topic_post", subject: "outbound" },
      [{ ...result, text: byline }], [{ index: 0, evidence: ["Looking for outbound software."] }]);
    expect(found).toEqual([]);
  });

  test("an index the model made up is ignored", () => {
    expect(buildSignalEvents({ trigger: "funding", subject: "B2B" }, [], [{ index: 4, company: "Acme" }])).toEqual([]);
  });
});

describe("which companies are followed up today", () => {
  const events = Array.from({ length: 10 }, (_, index) => ({
    trigger: "funding" as const,
    text: `Company ${index} raised new funding`,
    quote: "",
    url: `https://news.example.com/${index}`,
    observedAt: "2026-12-15T00:00:00.000Z",
    company: { name: `Company ${index}`, website: "", description: "" },
  }));
  const names = (daySlot: number) => companyEventsForDay(events, daySlot).map((event) => event.company?.name);

  test("a day follows up a fixed few, which is what caps the daily cost", () => {
    expect(names(0)).toHaveLength(COMPANIES_PER_SEARCH);
    expect(names(0)).toEqual(names(0));
  });

  test("the next day takes the next companies, so none is skipped for good", () => {
    expect(new Set([...names(0), ...names(1)]).size).toBe(COMPANIES_PER_SEARCH * 2);
  });

  test("a search that is asked every second day still gets through its companies", () => {
    // Moved by the day, eight companies and two industries gave the same four
    // companies every time.
    const eight = events.slice(0, 8);
    const followed = [0, 2, 4].flatMap((daySlot) => {
      const [search] = buildSignalSearches({ ...audience, triggers: ["funding"], daySlot });
      expect(search.subject).toBe("B2B SaaS");
      return companyEventsForDay(eight, search.round).map((event) => event.company?.name);
    });
    expect(new Set(followed).size).toBe(8);
  });

  test("events about people are not company follow-ups", () => {
    const person = { ...events[0], company: undefined, person: { name: "A", title: "B", linkedInUrl: "https://www.linkedin.com/in/a/" } };
    expect(companyEventsForDay([person], 0)).toEqual([]);
  });
});

describe("company names", () => {
  test("two spellings of one company can be the same", () => {
    expect(couldBeSameCompany("Perk", "Perk (formerly TravelPerk)")).toBe(true);
    expect(couldBeSameCompany("Recurly, Inc.", "Recurly")).toBe(true);
    expect(couldBeSameCompany("WRITER", "Writer")).toBe(true);
  });

  test("accents, a leading The and a longer trade name do not make another company", () => {
    expect(couldBeSameCompany("Societe Generale", "Société Générale")).toBe(true);
    expect(couldBeSameCompany("Browser Company", "The Browser Company")).toBe(true);
    expect(couldBeSameCompany("JP Morgan", "JPMorgan Chase & Co.")).toBe(true);
    expect(couldBeSameCompany("Acme™", "Acme")).toBe(true);
    expect(couldBeSameCompany("腾讯", "腾讯科技")).toBe(false);
    expect(couldBeSameCompany("腾讯", "腾讯 (Tencent)")).toBe(true);
  });

  test("a different company that only shares part of the name is not", () => {
    // Someone at Metabase does not work at Meta.
    expect(couldBeSameCompany("Meta", "Metabase")).toBe(false);
    expect(couldBeSameCompany("Ramp", "Rampart Security")).toBe(false);
    expect(couldBeSameCompany("Meadowport", "Meadow AI")).toBe(false);
    expect(couldBeSameCompany("Copley", "")).toBe(false);
  });
});

test("profile addresses from the web are stored in one form, or not at all", () => {
  expect(linkedInProfileUrl("https://linkedin.com/in/sam-rivera")).toBe("https://www.linkedin.com/in/sam-rivera/");
  expect(linkedInProfileUrl("https://uk.linkedin.com/in/sam-rivera/details")).toBe("https://www.linkedin.com/in/sam-rivera/");
  expect(linkedInProfileUrl("https://www.linkedin.com/company/acme")).toBe("");
  expect(linkedInProfileUrl("https://evil.example/in/pete")).toBe("");
});

test("a saved lead's signal has a short name, and a plain search hit has none", () => {
  expect(leadSignalLabel("funding")).toBe("Raised funding");
  expect(leadSignalLabel("post_comment")).toBe("Engaged with a post");
  expect(leadSignalLabel("post_reaction")).toBe("Engaged with a post");
  expect(leadSignalLabel("profile_search")).toBe("");
  expect(leadSignalLabel(undefined)).toBe("");
});

describe("the intent signal handed to the message writer", () => {
  const now = Date.parse("2026-12-23T12:00:00.000Z");

  // The first message is written when the invite is accepted, often weeks
  // after the signal was found. A message that calls a six week old round
  // "news" reads as automated, so the writer is told the real age.
  test("the age is counted at writing time, not when the lead was found", () => {
    expect(signalAge("2026-12-23T08:00:00.000Z", now)).toBe("today");
    expect(signalAge("2026-12-22T08:00:00.000Z", now)).toBe("yesterday");
    expect(signalAge("2026-12-16T12:00:00.000Z", now)).toBe("7 days ago");
    expect(signalAge("2026-11-25T12:00:00.000Z", now)).toBe("about 4 weeks ago");
    expect(signalAge("2026-09-23T12:00:00.000Z", now)).toBe("about 3 months ago");
    expect(signalAge(undefined, now)).toBe("");
    expect(signalAge("not a date", now)).toBe("");
  });

  test("a signal dated by day keeps that day in every time zone", () => {
    // Shown in the workspace's zone, a round announced on Dec 16 read "Dec 15"
    // to every customer in the Americas.
    for (const observedAt of ["2026-12-16T00:00:00.000Z", "2026-12-16"]) {
      expect(signalDay(observedAt, "America/New_York")).toBe("Dec 16");
      expect(signalDay(observedAt, "Asia/Kolkata")).toBe("Dec 16");
    }
    // A post has a time of day, so it follows the workspace like all other times.
    expect(signalDay("2026-12-16T02:00:00.000Z", "America/New_York")).toBe("Dec 15");
    expect(signalDay(undefined, "America/New_York")).toBe("");
    expect(signalDay("not a date", "America/New_York")).toBe("");
  });

  test("a company signal gives the writer what happened and when", () => {
    const text = intentSignalForDrafting(
      {
        signalType: "funding",
        leadReason: "Copley raised $5M",
        signalText: "Copley raised $5M",
        signalObservedAt: "2026-12-16T12:00:00.000Z",
      },
      now,
    );
    expect(text).toContain("their company raised funding");
    expect(text).toContain("What happened: Copley raised $5M");
    expect(text).toContain("When: 7 days ago");
    // The fact is stated once. Repeating it as "their own words" would let the
    // writer quote the company's news back as if the person had said it.
    expect(text).not.toContain("Their own words");
  });

  test("a post signal also carries the person's own words", () => {
    const text = intentSignalForDrafting(
      {
        signalType: "new_job",
        leadReason: "Started a new role: Head of Sales at ListAid",
        signalText: "I'm happy to share that I'm starting a new position as Head of Sales at ListAid!",
        signalObservedAt: "2026-12-22T08:00:00.000Z",
      },
      now,
    );
    expect(text).toContain("What happened: Started a new role: Head of Sales at ListAid");
    expect(text).toContain("Their own words in that post: I'm happy to share");
  });

  // Leads from search or post comments keep the wording the writer already
  // had. Only web signals get this block.
  test("leads without a web signal get nothing", () => {
    expect(intentSignalForDrafting({ signalType: "post_comment", signalText: "outbound" }, now)).toBe("");
    expect(intentSignalForDrafting({ signalText: "hiring sales" }, now)).toBe("");
    expect(intentSignalForDrafting({ signalType: "funding" }, now)).toBe("");
  });
});

describe("what a classic agent stores about signals", () => {
  // The form, REST and MCP all save through this. An older agent, or one made
  // without signals, must keep searching by title exactly as before.
  test("without ticked signals it is only the keyword list", () => {
    expect(
      classicAgentSignalSources({
        keywords: ["outbound"],
        competitorUrls: ["https://www.linkedin.com/company/acme"],
        hiringRoles: ["SDR"],
      }),
    ).toEqual({ competitorUrls: [], founderUrls: [], keywords: ["outbound"] });
  });

  // Competitor pages on an agent with job titles would otherwise be scanned
  // for every commenter, which is the Steal Customers behavior nobody asked for.
  test("competitor pages are kept only while that signal is ticked", () => {
    const urls = ["https://www.linkedin.com/company/acme"];
    expect(
      classicAgentSignalSources({ triggers: ["funding"], competitorUrls: urls }).competitorUrls,
    ).toEqual([]);
    expect(
      classicAgentSignalSources({ triggers: ["funding", "competitor_engagement"], competitorUrls: urls })
        .competitorUrls,
    ).toEqual(urls);
  });

  // An API update that only renames the agent sends back the stored value.
  // Running it through the cleaner again must not drop the signals.
  test("a stored signals setup survives being cleaned again", () => {
    const stored = classicAgentSignalSources({
      triggers: ["hiring", "topic_post"],
      hiringRoles: ["SDR"],
      keywords: ["cold outreach"],
    });
    expect(classicAgentSignalSources(stored)).toEqual(stored);
    expect(stored.triggers).toEqual(["hiring", "topic_post"]);
  });

  test("unknown signal names are dropped, not saved", () => {
    expect(classicAgentSignalSources({ triggers: ["funding", "website_visit"] }).triggers).toEqual(["funding"]);
  });
});

describe("filtering leads by signal", () => {
  test("no filter keeps every lead, a filter keeps only its own signal types", () => {
    expect(leadHasSignal(undefined, "")).toBe(true);
    expect(leadHasSignal("funding", "funding")).toBe(true);
    expect(leadHasSignal("hiring", "funding")).toBe(false);
    expect(leadHasSignal(undefined, "funding")).toBe(false);
    expect(leadHasSignal("post_reaction", "engagement")).toBe(true);
  });
});
