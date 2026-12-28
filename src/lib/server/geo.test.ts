import { expect, test } from "bun:test";
import { agentTargetLocations, matchesTargetLocation, searchableLocationNames, unreadablePlaces } from "./geo";
import type { Agent, ProductProfile } from "./types";

const agent = (...locations: string[]) => ({ filters: { locations } }) as unknown as Agent;

test("Worldwide and Remote are not places, so they limit nobody", () => {
  expect(agentTargetLocations(agent("Worldwide"), null)).toEqual([]);
  expect(agentTargetLocations(agent("Remote", "Global"), null)).toEqual([]);
  // Together with a real place the place still counts.
  expect(agentTargetLocations(agent("Remote", "Germany"), null)).toEqual(["Germany"]);
  const profile = { preferredLocations: ["Worldwide"] } as unknown as ProductProfile;
  expect(agentTargetLocations(agent(), profile)).toEqual([]);
});

test("every region the picker offers keeps people from all its countries", () => {
  for (const [region, location] of [
    ["Eastern Europe", "Prague, Czechia"],
    ["Eastern Europe", "Bucharest, Romania"],
    ["Southeast Asia", "Jakarta, Indonesia"],
    ["Southeast Asia", "Kuala Lumpur, Malaysia"],
    ["LATAM", "Bogotá, Colombia"],
    ["MENA", "Riyadh, Saudi Arabia"],
    ["Benelux", "Luxembourg"],
    ["Nordics", "Reykjavik, Iceland"],
    ["Europe", "Athens, Attiki, Greece"],
    ["APAC", "Manila, Philippines"],
    ["EMEA", "Nairobi, Kenya"],
    ["Middle East", "Doha, Qatar"],
    ["Latin America", "Buenos Aires, Argentina"],
  ]) expect(`${region}: ${matchesTargetLocation(location, [region])}`).toBe(`${region}: true`);
  expect(matchesTargetLocation("Austin, Texas, United States", ["Eastern Europe"])).toBe(false);
  expect(matchesTargetLocation("Mumbai, Maharashtra, India", ["Middle East"])).toBe(false);
});

test("a region's searches stay on its main countries", () => {
  // Each country is one search and the searches take turns, so a long list
  // here would leave the biggest markets unsearched for days.
  expect(searchableLocationNames(["Europe"])).toHaveLength(16);
  expect(searchableLocationNames(["Europe"])).not.toContain("malta");
});

test("a short country name is looked up in full, or LinkedIn could answer with a town", () => {
  expect(searchableLocationNames(["US", "the UK", "U.A.E."])).toEqual(["united states", "united kingdom", "united arab emirates"]);
  expect(searchableLocationNames(["Austin, Texas"])).toEqual(["Austin, Texas"]);
});

test("a city typed with its country keeps the way LinkedIn writes that city", () => {
  expect(matchesTargetLocation("London, England, United Kingdom", ["London, United Kingdom"])).toBe(true);
  expect(matchesTargetLocation("Greater London", ["London, UK"])).toBe(true);
  expect(matchesTargetLocation("Austin, Texas Metropolitan Area", ["Austin, TX, USA"])).toBe(true);
  expect(matchesTargetLocation("Paris, Île-de-France, France", ["London, United Kingdom"])).toBe(false);
});

test("several places typed as one text are a list, a city with its state or country is one place", () => {
  // Read as one place, "US, UK" would keep people from the last country only.
  for (const [typed, places] of [
    ["US, UK", ["US", "UK"]],
    ["United States, Canada, Australia", ["United States", "Canada", "Australia"]],
    ["Kuwait, Bahrain, Oman", ["Kuwait", "Bahrain", "Oman"]],
    ["Europe, Dubai", ["Europe", "Dubai"]],
    ["Paris, Berlin", ["Paris", "Berlin"]],
    ["Berlin, Munich", ["Berlin", "Munich"]],
    ["London, New York", ["London", "New York"]],
    ["London, Dubai, New York", ["London", "Dubai", "New York"]],
    ["London, Singapore", ["London", "Singapore"]],
    ["London, Dubai, Lagos, Accra", ["London", "Dubai", "Lagos", "Accra"]],
    ["Lisbon, Porto, Faro", ["Lisbon", "Porto", "Faro"]],
    ["Texas, Florida", ["Texas", "Florida"]],
    ["UK, California", ["UK", "California"]],
    ["California, Canada", ["California", "Canada"]],
    ["Germany, Remote", ["Germany"]],
    ["Worldwide, Remote", []],
    ["London, UK", ["London, UK"]],
    ["London, England, United Kingdom", ["London, England, United Kingdom"]],
    ["Austin, Texas, United States", ["Austin, Texas, United States"]],
    ["Paris, Texas", ["Paris, Texas"]],
    ["London, Ontario", ["London, Ontario"]],
    ["Georgia, United States", ["Georgia, United States"]],
    ["Atlanta, Georgia, United States", ["Atlanta, Georgia, United States"]],
    ["Seattle, Washington", ["Seattle, Washington"]],
    ["Buffalo, New York", ["Buffalo, New York"]],
    ["Mumbai, Maharashtra", ["Mumbai, Maharashtra"]],
    ["Bengaluru, Karnataka, India", ["Bengaluru, Karnataka, India"]],
    ["San Jose, Costa Rica", ["San Jose, Costa Rica"]],
    // LinkedIn writes the state's name.
    ["San Jose, CA", ["San Jose, California"]],
    ["Austin, TX, USA", ["Austin, Texas, USA"]],
    ["Spokane, WA", ["Spokane, Washington"]],
    ["Washington, D.C.", ["Washington, District of Columbia"]],
    ["Kelowna, BC", ["Kelowna, British Columbia"]],
    ["Perth, WA", ["Perth, australia"]],
    // The way LinkedIn writes it. As three places it opened the whole UK.
    ["Cambridge, Massachusetts, United States", ["Cambridge, Massachusetts, United States"]],
    ["London, Ontario, Canada", ["London, Ontario, Canada"]],
    ["North and South America", ["North America", "South America"]],
    // The place somebody rules out became the only one asked for.
    ["Worldwide except India", []],
    ["Anywhere outside the US", []],
    ["Europe (excluding Germany)", ["Europe"]],
    ["Europe, excluding Germany, France", ["Europe"]],
    ["LATAM (not Mexico), Spain", ["LATAM", "Spain"]],
    ["Non-EU Europe", ["Europe"]],
    ["US (no relocation)", ["US"]],
    ["Lyon (not remote)", ["Lyon"]],
    ["Oslo, NO", ["Oslo"]],
    ["Berlin, DE", ["Berlin, germany"]],
  ] as const) expect([typed, ...agentTargetLocations(agent(typed), null)]).toEqual([typed, ...places]);
});

test("nobody in a place the user typed is refused, however the text is read", () => {
  // "San Jose, CA" refused all of San Jose, and "London, Singapore" all of London.
  for (const [typed, ...places] of [
    ["San Jose, CA", "San Jose, California, United States", "San Francisco Bay Area"],
    ["Spokane, WA", "Spokane, Washington, United States"],
    ["Mandurah, WA", "Mandurah, Western Australia, Australia"],
    ["London, Singapore", "London, England, United Kingdom", "Singapore"],
    ["London, Texas", "London, England, United Kingdom", "Dallas, Texas, United States"],
    ["Vancouver, Washington", "Vancouver, Washington, United States"],
    ["Almaty, Kazakhstan", "Almaty, Almaty Region, Kazakhstan"],
  ]) {
    for (const place of places) {
      expect(`${typed} <- ${place}: ${matchesTargetLocation(place, agentTargetLocations(agent(typed), null))}`).toBe(`${typed} <- ${place}: true`);
    }
  }
  expect(matchesTargetLocation("Sydney, New South Wales, Australia", agentTargetLocations(agent("Spokane, WA"), null))).toBe(false);
});

test("the ways people name several countries or a region find those people", () => {
  // Each of these refused everybody with a place on the profile, without a word.
  for (const [typed, ...places] of [
    ["US & Canada", "US", "Canada"],
    ["US and UK", "US", "UK"],
    ["UK/Ireland", "UK", "Ireland"],
    ["Berlin and Munich", "Berlin", "Munich"],
    ["Worldwide / Remote"],
    ["Remote (US)", "us"],
    ["United States (remote)", "united states"],
    ["US only", "us"],
    ["Anywhere in Europe", "europe"],
    ["DACH region", "dach"],
    ["South America", "South America"],
    ["New England", "New England"],
    // One place, not two.
    ["Bosnia and Herzegovina", "Bosnia and Herzegovina"],
    ["Trinidad and Tobago", "Trinidad and Tobago"],
    ["Portland, OR", "Portland, Oregon"],
  ]) expect([typed, ...agentTargetLocations(agent(typed), null)]).toEqual([typed, ...places]);

  for (const [typed, place] of [
    ["US & Canada", "Toronto, Ontario, Canada"],
    ["Anywhere in Europe", "Berlin, Germany"],
    ["South America", "São Paulo, Brazil"],
    ["Central America", "San José, Costa Rica"],
    ["Baltics", "Riga, Latvia"],
    ["Southern Europe", "Athens, Greece"],
    ["NYC", "New York City Metropolitan Area"],
    ["Southern California", "Los Angeles, California, United States"],
    ["Greater London Area", "London, England, United Kingdom"],
  ]) expect(`${typed}: ${matchesTargetLocation(place, agentTargetLocations(agent(typed), null))}`).toBe(`${typed}: true`);
  expect(matchesTargetLocation("Austin, Texas, United States", agentTargetLocations(agent("South America"), null))).toBe(false);
  expect(matchesTargetLocation("London, England, United Kingdom", agentTargetLocations(agent("New England"), null))).toBe(false);
});

test("a region is searched by its countries", () => {
  // LinkedIn knows no place called "South America".
  expect(searchableLocationNames(["South America"])).toContain("brazil");
  expect(searchableLocationNames(agentTargetLocations(agent("Anywhere in Europe"), null))).toHaveLength(16);
});

test("a state written as a code still tells the country", () => {
  expect(matchesTargetLocation("Fremont, CA", ["United States"])).toBe(true);
  expect(matchesTargetLocation("Hamilton, ON", ["Canada"])).toBe(true);
  expect(matchesTargetLocation("Joondalup, WA", ["Australia"])).toBe(true);
  expect(matchesTargetLocation("Fremont, CA", ["United Kingdom"])).toBe(false);
});

test("The Netherlands is the Netherlands", () => {
  expect(matchesTargetLocation("Amsterdam, North Holland", ["The Netherlands"])).toBe(true);
  expect(matchesTargetLocation("The Hague, South Holland", ["The Hague"])).toBe(true);
});

test("a metro area without a country name belongs to its country", () => {
  expect(matchesTargetLocation("Greater St. Louis", ["United States"])).toBe(true);
  expect(matchesTargetLocation("Cleveland Metropolitan Area", ["United States"])).toBe(true);
  expect(matchesTargetLocation("Greater Düsseldorf Area", ["Germany"])).toBe(true);
  expect(matchesTargetLocation("Greater Jaipur Area", ["India"])).toBe(true);
  expect(matchesTargetLocation("Greater Tucson Area", ["United States"])).toBe(true);
  expect(matchesTargetLocation("Des Moines Metropolitan Area", ["United States"])).toBe(true);
  // Coventry is also a town in Rhode Island.
  expect(matchesTargetLocation("Coventry, Rhode Island, United States", ["United Kingdom"])).toBe(false);
});

test("a place we do not know has to be in the location", () => {
  expect(matchesTargetLocation("Reykjanesbær, Iceland", ["Iceland"])).toBe(true);
  expect(matchesTargetLocation("Akureyri", ["Iceland"])).toBe(false);
  expect(matchesTargetLocation("", ["Iceland"])).toBe(true);
});

// One matching word was enough. An agent for the United Kingdom took everyone
// in Sydney ("New South Wales") and Vancouver ("British Columbia").
test("a place is not mistaken for its namesake in another country", () => {
  for (const [place, wrong, right] of [
    ["Sydney, New South Wales, Australia", "United Kingdom", "Australia"],
    ["Vancouver, British Columbia, Canada", "Europe", "Canada"],
    ["Birmingham, Alabama, United States", "United Kingdom", "United States"],
    ["Birmingham, Alabama Metropolitan Area", "Birmingham", "United States"],
    ["Paris, Texas, United States", "France", "Texas"],
    ["Santa Fe, New Mexico, United States", "Mexico", "United States"],
    ["London, Ontario, Canada", "London", "Canada"],
    ["Dublin, CA", "Ireland", "United States"],
    ["Seattle, WA", "Australia", "United States"],
    ["Londonderry, Northern Ireland, United Kingdom", "Ireland", "United Kingdom"],
    ["Bogota, D.C., Capital District, Colombia", "United States", "Colombia"],
    ["Florianópolis, SC, Brasil", "United States", "Florianópolis"],
    ["Melbourne, Victoria", "United States", "Australia"],
    ["Washington, DC, US", "Colombia", "United States"],
  ]) {
    expect(`${place} in ${wrong}: ${matchesTargetLocation(place, [wrong])}`).toBe(`${place} in ${wrong}: false`);
    expect(`${place} in ${right}: ${matchesTargetLocation(place, [right])}`).toBe(`${place} in ${right}: true`);
  }
});

test("two letters that mean a country at home, and names two countries share, refuse nobody", () => {
  for (const [place, target] of [
    ["Chennai, TN", "India"], ["Milan, MI", "Italy"], ["Amsterdam, NH", "Netherlands"], ["Berlin, DE", "Germany"],
    ["Hong Kong, China", "Hong Kong"], ["Taiwan, Province of China", "Taiwan"],
    ["Atlanta, Georgia, United States", "Georgia"], ["Tbilisi, Georgia", "Georgia"],
    ["Cambridge", "United Kingdom"], ["Greater London", "Europe"], ["Boulder, Colorado, United States", "Boulder"],
  ]) expect(`${place} in ${target}: ${matchesTargetLocation(place, [target])}`).toBe(`${place} in ${target}: true`);
});

// LinkedIn's locations are in English. These agents searched every day and
// dropped each person they found, without a word to the owner.
test("a place typed in another language is the same place", () => {
  for (const [typed, location, places] of [
    ["日本", "Tokyo, Japan", ["japan"]],
    ["東京", "Greater Tokyo Area", ["tokyo"]],
    ["Германия", "Berlin, Germany", ["germany"]],
    ["США, Канада", "Austin, Texas, United States", ["united states", "canada"]],
    ["الإمارات", "Dubai, United Arab Emirates", ["united arab emirates"]],
    ["Allemagne", "Munich, Bavaria, Germany", ["germany"]],
    ["日本、韓国", "Seoul, South Korea", ["japan", "south korea"]],
    ["ヨーロッパ", "Lyon, France", ["europe"]],
    ["香港", "Hong Kong SAR", ["hong kong"]],
  ] as const) {
    const targets = agentTargetLocations(agent(typed), null);
    expect([typed, ...targets]).toEqual([typed, ...places]);
    expect([typed, matchesTargetLocation(location, targets)]).toEqual([typed, true]);
    expect([typed, matchesTargetLocation("Sao Paulo, Brazil", targets)]).toEqual([typed, false]);
  }
  expect(agentTargetLocations(agent("全世界"), null)).toEqual([]);
});

test("a place nobody could be matched to is reported, and one we can read never is", () => {
  expect(unreadablePlaces(["札幌, 日本", "Germany"])).toEqual(["札幌"]);
  expect(unreadablePlaces(["Île-de-France", "München", "日本", "Remote", "Victoria, Australia"])).toEqual([]);
});
