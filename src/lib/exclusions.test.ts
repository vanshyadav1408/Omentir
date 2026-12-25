import { describe, expect, test } from "bun:test";
import {
  BLOCKABLE_COUNTRIES,
  buildExclusionKeys,
  companyExclusionKey,
  isLeadExcluded,
  parseCountryExclusion,
  parseExclusionInput,
  unreadableExclusions,
} from "./exclusions";

describe("blacklist matching", () => {
  // The blacklist exists so a customer, competitor or partner is never
  // contacted. A miss means outreach goes to someone the user said not to
  // touch, so the match has to survive how LinkedIn writes names and links.
  test("a profile link blocks that person however the link was copied", () => {
    const keys = buildExclusionKeys(parseExclusionInput("https://www.linkedin.com/in/Jane-Doe/?utm=x"));
    expect(isLeadExcluded({ linkedInUrl: "https://linkedin.com/in/jane-doe" }, keys)).toBe(true);
    expect(isLeadExcluded({ linkedInUrl: "https://www.linkedin.com/in/john-doe" }, keys)).toBe(false);
  });

  test("a company name blocks everyone at it, ignoring legal suffixes and case", () => {
    const keys = buildExclusionKeys(parseExclusionInput("Acme, Inc.\nglobex"));
    expect(isLeadExcluded({ company: "ACME" }, keys)).toBe(true);
    expect(isLeadExcluded({ company: "Globex GmbH" }, keys)).toBe(true);
    expect(isLeadExcluded({ company: "Acme Robotics" }, keys)).toBe(false);
    expect(isLeadExcluded({ company: "" }, keys)).toBe(false);
  });

  test("legal forms with dots, slashes and spaces are still legal forms", () => {
    // Someone at "Nestlé S.A." was contacted although Nestlé was blocked.
    const keys = buildExclusionKeys(parseExclusionInput("Nestlé\nPhilips N.V.\nNovo Nordisk A/S\nOtto GmbH & Co. KG\nSAP"));
    for (const company of [
      "Nestlé S.A.", "Nestle SA", "NESTLÉ", "Philips", "Novo Nordisk", "Novo Nordisk AS", "Otto", "SAP SE", "Nestlé®",
    ]) {
      expect([company, isLeadExcluded({ company }, keys)]).toEqual([company, true]);
    }
    for (const company of ["Nestlé Purina", "Philips Lighting", "Novo", "Ottobock"]) {
      expect([company, isLeadExcluded({ company }, keys)]).toEqual([company, false]);
    }
  });

  test("names in any script are blocked, not dropped", () => {
    const names = "腾讯\nЯндекс\nトヨタ自動車\nشركة";
    const keys = buildExclusionKeys(parseExclusionInput(names));
    for (const company of names.split("\n")) expect(isLeadExcluded({ company }, keys)).toBe(true);
    expect(isLeadExcluded({ company: "阿里巴巴" }, keys)).toBe(false);
    // Vowel signs are part of a Thai name. Without them these two are one.
    expect(companyExclusionKey("กิน")).not.toBe(companyExclusionKey("กัน"));
  });

  test("a name written in two scripts is one company", () => {
    // People at "KDDI株式会社" were contacted although KDDI was blocked.
    const keys = buildExclusionKeys(parseExclusionInput("KDDI\nYandex\nAcme"));
    for (const company of ["KDDI株式会社", "Yandex (Яндекс)", "Acme ⚡️"]) {
      expect([company, isLeadExcluded({ company }, keys)]).toEqual([company, true]);
    }
    expect(isLeadExcluded({ company: "KDDI" }, buildExclusionKeys(parseExclusionInput("KDDI株式会社")))).toBe(true);
    expect(isLeadExcluded({ company: "株式会社トヨタ" }, keys)).toBe(false);
  });

  test("a customer listed by website is blocked by name", () => {
    // "nestle.com" was taken as a company of that name, which nobody works at.
    const keys = buildExclusionKeys(parseExclusionInput("nestle.com\nwww.acme-labs.co.uk\nmonday.com"));
    for (const company of ["Nestlé", "Acme Labs", "monday.com", "Monday"]) {
      expect([company, isLeadExcluded({ company }, keys)]).toEqual([company, true]);
    }
    expect(isLeadExcluded({ company: "Nestlé Purina" }, keys)).toBe(false);
    expect(isLeadExcluded({ company: "Acme" }, keys)).toBe(false);
  });

  test("a company link without hyphens matches the name it runs together", () => {
    const keys = buildExclusionKeys(parseExclusionInput("https://www.linkedin.com/company/thebrowsercompany"));
    expect(isLeadExcluded({ company: "The Browser Company" }, keys)).toBe(true);
    expect(isLeadExcluded({ company: "The Browser" }, keys)).toBe(false);
  });

  test("the user learns which lines block nobody", () => {
    // A link by number was saved as a company called "1441", which no profile
    // carries.
    const text = "Acme\nhttps://www.linkedin.com/company/1441/\nhttps://example.com/about\n***\n";
    expect(parseExclusionInput(text).map((entry) => entry.value)).toEqual(["Acme"]);
    expect(unreadableExclusions(text)).toEqual([
      "https://www.linkedin.com/company/1441/", "https://example.com/about", "***",
    ]);
  });

  test("a LinkedIn company link matches the company name on profiles", () => {
    const [entry] = parseExclusionInput("https://www.linkedin.com/company/initech-llc/");
    expect(entry).toMatchObject({ kind: "company", key: companyExclusionKey("Initech") });
  });

  test("links that are neither a person nor a company are dropped, not saved as company names", () => {
    expect(parseExclusionInput("https://example.com/about\nhttps://www.linkedin.com/feed/")).toEqual([]);
  });

  test("duplicates collapse", () => {
    expect(parseExclusionInput("Acme\nacme inc\n ACME ")).toHaveLength(1);
  });

  test("a bare legal suffix stays itself instead of becoming empty", () => {
    expect(companyExclusionKey("Inc")).toBe("inc");
  });
});

describe("blocked countries", () => {
  // Blocking a country is a promise that nobody there is contacted. LinkedIn
  // often leaves the country out ("Mumbai", "Greater Seattle Area"), so the
  // match has to place the location first. Blocking on a guess would quietly
  // throw away real leads, so a location we cannot place stays unblocked.
  const keys = buildExclusionKeys([parseCountryExclusion("India")!]);

  test("blocks a lead whose location names the country or only one of its cities", () => {
    expect(isLeadExcluded({ location: "Bengaluru, Karnataka, India" }, keys)).toBe(true);
    expect(isLeadExcluded({ location: "Mumbai" }, keys)).toBe(true);
  });

  test("leaves people in other countries alone, even where the name looks alike", () => {
    expect(isLeadExcluded({ location: "Indianapolis, Indiana, United States" }, keys)).toBe(false);
    expect(isLeadExcluded({ location: "London, England, United Kingdom" }, keys)).toBe(false);
  });

  test("a blank or unplaceable location is not blocked", () => {
    expect(isLeadExcluded({ location: "" }, keys)).toBe(false);
    expect(isLeadExcluded({ location: "Remote" }, keys)).toBe(false);
    expect(isLeadExcluded({}, keys)).toBe(false);
  });

  test("a country block does not switch off the person and company blocks", () => {
    const mixed = buildExclusionKeys([parseCountryExclusion("India")!, ...parseExclusionInput("Acme")]);
    expect(isLeadExcluded({ company: "Acme Inc", location: "Berlin, Germany" }, mixed)).toBe(true);
    expect(isLeadExcluded({ company: "Globex", location: "Berlin, Germany" }, mixed)).toBe(false);
  });

  test("only a country we can recognise on a profile can be blocked", () => {
    expect(parseCountryExclusion("Atlantis")).toBeNull();
    expect(parseCountryExclusion(" united states ")).toEqual({
      kind: "country",
      value: "United States",
      key: "united states",
    });
  });

  test("every country Settings offers can be saved and then matches itself", () => {
    for (const country of BLOCKABLE_COUNTRIES) {
      const entry = parseCountryExclusion(country);
      expect(entry).not.toBeNull();
      expect(isLeadExcluded({ location: country }, buildExclusionKeys([entry!]))).toBe(true);
    }
  });
});
