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
  linkedInProfileUrl,
  signalAge,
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
        person: { name: "Alan O", title: "Retail Partnerships Lead at ListAid", linkedInUrl: "https://www.linkedin.com/in/alan/" },
      },
    ]);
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

  test("a different company that only shares part of the name is not", () => {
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
