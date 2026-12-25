import { expect, test } from "bun:test";
import { hasMonthlySearchLimit, hasSearchPause, parseCompanyResults, parseLinkedInSearchUrl, parsePeopleResults, parsePostResults } from "./web-search";

// Mirrors the shape of LinkedIn's current server-rendered search page:
// result anchors with plain text lines for name, degree, headline,
// location, in hashed-class markup.
const PEOPLE_HTML = `<div data-sdui-screen="com.linkedin.sdui.flagshipnav.search.SearchResultsPeople">
<a href="https://www.linkedin.com/in/ankittgaur/"><div>Ankitt Gaur</div><span>Ankitt Gaur</span><span>• 2nd</span><p>Founder &amp; CEO OrbitXpay.com</p><p>Dubai, United Arab Emirates</p><img src="https://media.licdn.com/dms/image/ankitt.jpg"></a>
<a href="https://www.linkedin.com/in/skandrani/"><div>Shai Skandrani</div><span>Shai Skandrani</span><span>• 3rd</span><p>CEO &amp; Founder at Webstick</p><p>Israel</p></a>
<a href="https://www.linkedin.com/in/ankittgaur/"><div>duplicate anchor</div></a>
</div>`;

const COMPANY_HTML = `<div data-sdui-screen="com.linkedin.sdui.flagshipnav.search.SearchResultsCompanies">
<a href="https://www.linkedin.com/company/tech-foundry-global/"></a>
<a href="https://www.linkedin.com/company/tech-foundry-global/"><div>Tech Foundry</div><span>Tech Foundry</span><p>Technology, Information and Internet</p><p>London</p><span>Follow</span></a>
<a href="https://www.linkedin.com/company/techbarcelona2021/"><div>Tech Barcelona</div><span>Tech Barcelona</span><p>Non-profit Organizations</p><p>Barcelona</p></a>
</div>`;

test("people results parse name, headline, location, degree and picture", () => {
  const items = parsePeopleResults(PEOPLE_HTML);
  expect(items).toHaveLength(2);
  expect(items[0]).toMatchObject({
    public_identifier: "ankittgaur",
    profile_url: "https://www.linkedin.com/in/ankittgaur/",
    name: "Ankitt Gaur",
    headline: "Founder & CEO OrbitXpay.com",
    location: "Dubai, United Arab Emirates",
    network_distance: "DISTANCE_2",
    profile_picture_url: "https://media.licdn.com/dms/image/ankitt.jpg",
  });
  expect(items[1].name).toBe("Shai Skandrani");
  expect(items[1].network_distance).toBe("DISTANCE_3");
});

test("company results parse name, industry and location, and keep the slug as public identifier", () => {
  const items = parseCompanyResults(COMPANY_HTML);
  expect(items).toHaveLength(2);
  expect(items[0]).toMatchObject({
    id: "tech-foundry-global",
    public_identifier: "tech-foundry-global",
    name: "Tech Foundry",
    industry: "Technology, Information and Internet",
    location: "London",
  });
});

test("post results pair activity ids with their card text in order", () => {
  const html = String.raw`<div data-sdui-screen="com.linkedin.sdui.flagshipnav.search.SearchResultsContent">
<div>Feed post</div><div>Mehdi Lakhdhar</div><span>• 3rd+</span><p>Applied AI Engineer</p><span>5d</span><span>Follow</span><p>AI is not just chatbots anymore.</p>
<script>{\"activityId\":\"7526055256527638528\"},{\"postSlugUrl\":\"https://www.linkedin.com/posts/mehdi_ugcPost-7526055158959493120-6Olb\"}</script>
</div>`;
  const items = parsePostResults(html);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({
    id: "7526055256527638528",
    social_id: "urn:li:activity:7526055256527638528",
    share_url: "https://www.linkedin.com/posts/mehdi_ugcPost-7526055158959493120-6Olb",
    author: { name: "Mehdi Lakhdhar", headline: "Applied AI Engineer" },
  });
  expect(items[0].text).toContain("chatbots");
});

test("post results are read from pushed page chunks, including a card keyed by its share", () => {
  // December 2026: LinkedIn stopped shipping the page data as one list and
  // pushes it chunk by chunk. Reading only the old list made every post search
  // answer with nothing and no error, which emptied Steal Customers' search
  // for competitor discussions.
  const card = "u_cardcardcard";
  const flight =
    `"id":"commentsSectionAnchor-urn:li:ugcPost:7111111111111111111"}],"collectionId":"x-commentList${card}FeedType_FLAGSHIP_SEARCH"` +
    `{"activityUrn":{"activityId":"7222222222222222222"}}},"prioritizedProfileId":null,"postSlugUrl":"https://www.linkedin.com/posts/john_it\'s-ai-ugcPost-7111111111111111111-AbCd"`;
  // A chunk may end in the middle of a word.
  const cut = flight.indexOf("FeedType_") + 4;
  const push = (chunk: string) =>
    `<script>window.__como_rehydration__.push('${chunk.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}');</script>`;
  const html = `<div data-sdui-screen="com.linkedin.sdui.flagshipnav.search.SearchResultsContent">
<div role="listitem" componentkey="update-card-focus${card}FeedType_FLAGSHIP_SEARCH"><h2>Feed post</h2><a href="https://www.linkedin.com/in/john/" aria-label="John Lester 3rd+">John</a><p>John Lester</p><p>• 3rd+</p><p>Head of Sales at Acme</p><p>1w •</p><p>Follow</p><span data-testid="expandable-text-box">AI SDRs are booking meetings.</span></div></div>
<script id="rehydrate-data-init">window.__como_rehydration__ = [];</script>${push(flight.slice(0, cut))}${push(flight.slice(cut))}`;
  const items = parsePostResults(html);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({
    id: "7222222222222222222",
    social_id: "urn:li:activity:7222222222222222222",
    // Likes are filed under the share, so it has to survive too.
    thread_urn: "urn:li:ugcPost:7111111111111111111",
    text: "AI SDRs are booking meetings.",
    // Without the headline every author failed the job title check, so finding
    // people through the posts they write never returned anybody.
    author: {
      name: "John Lester",
      headline: "Head of Sales at Acme",
      network_distance: "DISTANCE_3",
      profile_url: "https://www.linkedin.com/in/john/",
    },
  });
  // An author without a headline is followed by the age of the post instead.
  const [untitled] = parsePostResults(html.replace("<p>Head of Sales at Acme</p>", ""));
  expect(untitled.author).not.toHaveProperty("headline");
});

test("copied LinkedIn URLs parse into the search they describe", () => {
  expect(parseLinkedInSearchUrl("https://www.linkedin.com/search/results/people/?keywords=founder&geoUrn=%5B%22101282230%22%5D&currentCompany=%5B%22853178%22%5D")).toEqual({
    kind: "search",
    resultType: "PEOPLE",
    keywords: "founder",
    filters: [
      { key: "geoUrn", values: ["101282230"] },
      { key: "currentCompany", values: ["853178"] },
    ],
    pageUrl: "https://www.linkedin.com/search/results/people/?keywords=founder&geoUrn=%5B%22101282230%22%5D&currentCompany=%5B%22853178%22%5D",
  });
  // The copied page is what gets paged, so filters this parser does not read
  // (title, network, industry) still apply. A stale page number is dropped.
  expect(parseLinkedInSearchUrl("https://www.linkedin.com/search/results/people/?keywords=cto&network=%5B%22S%22%5D&titleFreeText=cto&page=4")).toMatchObject({
    pageUrl: "https://www.linkedin.com/search/results/people/?keywords=cto&network=%5B%22S%22%5D&titleFreeText=cto",
  });
  expect(parseLinkedInSearchUrl("https://www.linkedin.com/search/results/companies/?keywords=tech")).toMatchObject({ kind: "search", resultType: "COMPANIES", keywords: "tech" });
  expect(parseLinkedInSearchUrl("https://www.linkedin.com/search/results/content/?keywords=AI")).toMatchObject({ kind: "search", resultType: "CONTENT" });
  expect(parseLinkedInSearchUrl("https://www.linkedin.com/in/ankittgaur/")).toEqual({ kind: "profile", identifier: "ankittgaur" });
  expect(parseLinkedInSearchUrl("https://www.linkedin.com/company/tech-mahindra/")).toEqual({ kind: "company", identifier: "tech-mahindra" });
  expect(parseLinkedInSearchUrl("https://www.linkedin.com/sales/search/people?keywords=cto")).toMatchObject({ kind: "search", resultType: "PEOPLE", keywords: "cto" });
  expect(parseLinkedInSearchUrl("https://www.linkedin.com/sales/search/people?query=(keywords:%22vp%20sales%22)")).toMatchObject({ keywords: "vp sales" });
  expect(parseLinkedInSearchUrl("https://example.com/search/results/people/?keywords=x")).toBeNull();
  expect(parseLinkedInSearchUrl("https://www.linkedin.com/feed/")).toBeNull();
  expect(parseLinkedInSearchUrl("not a url")).toBeNull();
});

test("pages without a results region return nothing instead of navigation links", () => {
  expect(parsePeopleResults(`<a href="https://www.linkedin.com/in/me/">Me</a>`)).toEqual([]);
});

test("people cards with mutual-connection anchors still keep the card owner and extract Flight memberId + avatar", () => {
  const html = `<div data-sdui-screen="com.linkedin.sdui.flagshipnav.search.SearchResultsPeople">
    <div role="listitem">
      <a href="https://www.linkedin.com/in/ypatni/">
        <div id="label-1">Yash Patni</div>
        <figure aria-labelledby="label-1"></figure>
        <p>Yash Patni • 2nd</p>
        <p>Software Engineer @ Stripe</p>
        <p>Seattle, Washington, United States</p>
      </a>
      <div id="SearchResultsACoAADINs4gBDQbkrFTvSCwqfcldRd1sUoZ5s7A"></div>
      <div id="SearchResultssnippet_ACoAADINs4gBDQbkrFTvSCwqfcldRd1sUoZ5s7A">
        <p><a href="https://www.linkedin.com/in/sdow/">Sam Dow</a> &amp; <a href="https://www.linkedin.com/in/adam-helmey/">Adam Helmey</a> are mutual connections</p>
      </div>
    </div>
    <script id="rehydrate-data">window.__como_rehydration__ = ${JSON.stringify([
      JSON.stringify({
        profileNavTargets: {
          "ACoAADINs4gBDQbkrFTvSCwqfcldRd1sUoZ5s7A": "https://www.linkedin.com/in/ypatni",
        },
        "aria-labelledby": "label-1",
        renderPayload: {
          rootUrl: "https://media.licdn.com/dms/image/v2/photo_",
          imageRenditions: [{ width: 400, height: 400, suffixUrl: "400_400.jpg" }],
        },
      }),
    ])}</script>
  </div>`;
  const items = parsePeopleResults(html);
  expect(items).toEqual([
    {
      id: "ACoAADINs4gBDQbkrFTvSCwqfcldRd1sUoZ5s7A",
      provider_id: "ACoAADINs4gBDQbkrFTvSCwqfcldRd1sUoZ5s7A",
      public_identifier: "ypatni",
      profile_url: "https://www.linkedin.com/in/ypatni/",
      name: "Yash Patni",
      headline: "Software Engineer @ Stripe",
      location: "Seattle, Washington, United States",
      profile_picture_url: "https://media.licdn.com/dms/image/v2/photo_400_400.jpg",
      network_distance: "DISTANCE_2",
    },
  ]);
});

test("the monthly search limit is read from LinkedIn's notice on a nearly empty page", () => {
  const notice = "<section><h2>You've reached the monthly limit for profile searches</h2></section>";
  expect(hasMonthlySearchLimit(`${PEOPLE_HTML}${notice}`, 2)).toBe(true);
  expect(hasMonthlySearchLimit(PEOPLE_HTML, 2)).toBe(false);
  // A full page is not limited, whatever text a bundle carries.
  expect(hasMonthlySearchLimit(`${PEOPLE_HTML}${notice}`, 10)).toBe(false);
});

// LinkedIn answers a paused search with a normal page and no people. Read as
// "nobody matches", it kept every agent searching on an account that LinkedIn
// had already stopped, and the owner never learned why no leads came in.
test("a search page that is empty because LinkedIn paused the account is told apart from no matches", () => {
  const page = (text: string) =>
    `<div data-sdui-screen="com.linkedin.sdui.flagshipnav.search.SearchResultsPeople"><p>${text}</p></div>`;
  const paused = page(
    "Our systems have detected unusual search traffic coming from your account</p><p>To protect member privacy and system security, search activity on your account has been paused. Try again later.",
  );
  expect(hasSearchPause(paused, 0)).toBe(true);
  expect(hasSearchPause(paused, 3)).toBe(false);
  expect(hasSearchPause(page("No results found"), 0)).toBe(false);
  expect(hasSearchPause(page("Something went wrong. Try again later."), 0)).toBe(false);
});

const card = (lines: string, after = "") =>
  `<div data-sdui-screen="s"><div class="x" role="listitem"><a href="https://www.linkedin.com/in/jane-doe/">${lines}</a>${after}</div><div class="x" role="listitem"><p>LinkedIn Member</p></div></div>`;

// Many cards have no place. The line under it was taken for one, no target
// country matched "Current: Head of Sales at Acme", and the person was dropped
// without a look at their profile.
test("a card without a place says so instead of taking the next text for it", () => {
  const lines = "<p>Jane Doe</p><p>• 2nd</p><p>Head of Sales at Acme</p>";
  const [bare] = parsePeopleResults(card(lines));
  const [withSnippet] = parsePeopleResults(card(lines, '<div id="SearchResultssnippet_ACoAA1"><p>Current: Head of Sales at Acme</p></div>'));
  for (const person of [bare, withSnippet]) {
    expect(person).toMatchObject({ name: "Jane Doe", headline: "Head of Sales at Acme", network_distance: "DISTANCE_2" });
    expect(person).not.toHaveProperty("location");
  }
});

// LinkedIn writes "2nd" in the account's own language. Read as the headline, it
// failed every job title check, so such an account never found anybody.
test("the degree label is recognised in other languages, on its own line or behind the name", () => {
  for (const degree of ["• 2e", "• 2º", "• 2.", "• 2:a", "• ke-2"]) {
    for (const lines of [`<p>Jane Doe</p><p>${degree}</p>`, `<p>Jane Doe</p><p>Jane Doe ${degree}</p>`, `<p>Jane Doe ${degree}</p>`]) {
      expect(parsePeopleResults(card(`${lines}<p>Head of Sales</p><p>Lyon, France</p>`))[0]).toMatchObject({
        name: "Jane Doe",
        headline: "Head of Sales",
        location: "Lyon, France",
        network_distance: "DISTANCE_2",
      });
    }
  }
});

// Button words were searched for anywhere in the text, so an agent looking for
// financial services firms lost every company with "Services" in its name.
test("names and places that contain a button's word are kept, the buttons are not", () => {
  const companies = ["Northgate Financial Services", "ConnectWise", "Message Bird", "Follow"]
    .map((name, index) => `<div role="listitem"><a href="https://www.linkedin.com/company/c${index}/"><p>${name}</p><p>Software</p><p>Hartford, Connecticut</p></a></div>`)
    .join("");
  const found = parseCompanyResults(`<div data-sdui-screen="s">${companies}</div>`);
  expect(found.map((company) => company.name)).toEqual(["Northgate Financial Services", "ConnectWise", "Message Bird"]);
  expect(found[0].location).toBe("Hartford, Connecticut");
  const [person] = parsePeopleResults(card("<p>Jane Doe</p><p>• 2nd</p><p>Head of Sales</p><p>12K followers</p>"));
  expect(person).not.toHaveProperty("location");
});

test("a link from the All tab, or without www, opens the full list of people", () => {
  const parsed = parseLinkedInSearchUrl("https://linkedin.com/search/results/all/?keywords=cto");
  expect(parsed).toMatchObject({ resultType: "PEOPLE", pageUrl: "https://www.linkedin.com/search/results/people/?keywords=cto" });
  expect(parseLinkedInSearchUrl("https://uk.linkedin.com/search/results/people/?keywords=cto")).toMatchObject({
    pageUrl: "https://www.linkedin.com/search/results/people/?keywords=cto",
  });
});
