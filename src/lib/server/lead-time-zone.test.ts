import { describe, expect, test } from "bun:test";
import { buildExclusionKeys, isLocationBlocked, parseCountryExclusion } from "@/lib/exclusions";
import { resolveLeadCountry, resolveLeadTimeZone } from "./lead-time-zone";

const NEW_YORK = "America/New_York";
const CHICAGO = "America/Chicago";
const DENVER = "America/Denver";
const LOS_ANGELES = "America/Los_Angeles";

// Read wrongly, a lead gets the invite in the middle of their night, and a
// country blocked in Settings lets its people through.
describe("a place is not mistaken for its better known namesake", () => {
  test.each([
    // A state or province counts before a city abroad.
    ["Birmingham, Alabama Metropolitan Area", CHICAGO, "united states"],
    ["Greater Birmingham, Alabama Area", CHICAGO, "united states"],
    ["Melbourne, Florida Area", NEW_YORK, "united states"],
    ["Dublin, Ohio Area", NEW_YORK, "united states"],
    ["Rome, Georgia Area", NEW_YORK, "united states"],
    ["Liverpool, New York", NEW_YORK, "united states"],
    ["Wellington, Florida", NEW_YORK, "united states"],
    ["London, Ontario", "America/Toronto", "canada"],
    ["Cambridge, Ontario", "America/Toronto", "canada"],
    ["Sydney, Nova Scotia", "America/Halifax", "canada"],
    // The widest part counts, also when a town is named after a country or a province.
    ["New Brunswick, New Jersey", NEW_YORK, "united states"],
    ["Ontario, Oregon", LOS_ANGELES, "united states"],
    ["Holland, Ohio", NEW_YORK, "united states"],
    ["Tijuana, Baja California, Mexico", "America/Tijuana", "mexico"],
    ["Delaware, Ontario, Canada", "America/Toronto", "canada"],
    ["Washington, England", "Europe/London", "united kingdom"],
    ["Virginia, Free State, South Africa", "Africa/Johannesburg", "south africa"],
    ["Hyderabad, Sindh, Pakistan", "Asia/Karachi", "pakistan"],
    // How LinkedIn's search writes them.
    ["Birmingham, AL", CHICAGO, "united states"],
    ["Cambridge, MA", NEW_YORK, "united states"],
    ["Dublin, CA", LOS_ANGELES, "united states"],
    ["Vienna, VA", NEW_YORK, "united states"],
    ["Naples, FL", NEW_YORK, "united states"],
    ["Wellington, CO", DENVER, "united states"],
    ["New Brunswick, NJ", NEW_YORK, "united states"],
    ["Holland, MI", NEW_YORK, "united states"],
    ["Ontario, CA", LOS_ANGELES, "united states"],
    ["London, ON", "America/Toronto", "canada"],
    ["Sydney, NS", "America/Halifax", "canada"],
  ])("%s", (location, zone, country) => {
    expect([resolveLeadTimeZone(location), resolveLeadCountry(location)]).toEqual([zone, country]);
  });

  test("blocking a country blocks these people, and not the ones over there", () => {
    const blocked = (country: string) => buildExclusionKeys([parseCountryExclusion(country)!]);
    for (const location of ["Birmingham, Alabama Metropolitan Area", "Birmingham, AL"]) {
      expect(isLocationBlocked(location, blocked("United States"))).toBe(true);
      expect(isLocationBlocked(location, blocked("United Kingdom"))).toBe(false);
    }
  });
});

test.each([
  ["Portland, Maine, United States", NEW_YORK],
  ["Portland, ME", NEW_YORK],
  ["Richmond, California, United States", LOS_ANGELES],
  ["Richmond, CA", LOS_ANGELES],
  ["Pasadena, Texas, United States", CHICAGO],
  ["Bellevue, Nebraska, United States", CHICAGO],
  ["Bellevue, NE", CHICAGO],
  ["Long Beach, New York, United States", NEW_YORK],
  ["Oakland County, Michigan, United States", NEW_YORK],
  ["Louisville, Colorado, United States", DENVER],
  ["Costa Mesa, California, United States", LOS_ANGELES],
  ["Fort Washington, Maryland, United States", NEW_YORK],
  ["Greater Tampa Bay Area", NEW_YORK],
])("the state named next to a city decides the clock: %s", (location, zone) => {
  expect(resolveLeadTimeZone(location)).toBe(zone);
});

// What the two rules above must leave alone.
test.each([
  ["Birmingham, England, United Kingdom", "Europe/London", "united kingdom"],
  ["Greater London", "Europe/London", "united kingdom"],
  ["Cambridge, Waikato, New Zealand", "Pacific/Auckland", "new zealand"],
  ["Perth, Western Australia", "Australia/Perth", "australia"],
  ["Perth, WA", "Australia/Perth", "australia"],
  ["Sydney, NSW", "Australia/Sydney", "australia"],
  ["Seattle, WA", LOS_ANGELES, "united states"],
  ["Portland, Oregon Metropolitan Area", LOS_ANGELES, "united states"],
  ["San Francisco Bay Area", LOS_ANGELES, "united states"],
  ["Washington, District of Columbia, United States", NEW_YORK, "united states"],
  ["Washington, D.C.", NEW_YORK, "united states"],
  ["Washington DC-Baltimore Area", NEW_YORK, "united states"],
  ["Seattle, Washington, United States", LOS_ANGELES, "united states"],
  ["Ontario, California, United States", LOS_ANGELES, "united states"],
  ["Ontario, New York", NEW_YORK, "united states"],
  ["Hong Kong, China", "Asia/Hong_Kong", "hong kong"],
  ["Taiwan, Province of China", "Asia/Taipei", "taiwan"],
  ["Istanbul, Istanbul, Türkiye", "Europe/Istanbul", "turkey"],
  // Two letters that stand for the country or a province at home.
  ["Toronto, CA", "America/Toronto", "canada"],
  ["Berlin, DE", "Europe/Berlin", "germany"],
  ["Mumbai, IN", "Asia/Kolkata", "india"],
  ["Jaipur, IN", "Asia/Kolkata", "india"],
  ["Chennai, TN", "Asia/Kolkata", "india"],
  ["Tel Aviv, IL", "Asia/Jerusalem", "israel"],
  ["Amsterdam, NH", "Europe/Amsterdam", "netherlands"],
  // Nobody is placed on a guess.
  ["Tbilisi, Georgia", NEW_YORK, null],
  ["Muncie, IN", null, null],
  ["Remote", null, null],
  ["", null, null],
])("%s is still read right", (location, zone, country) => {
  expect([resolveLeadTimeZone(location), resolveLeadCountry(location)]).toEqual([zone, country]);
});
