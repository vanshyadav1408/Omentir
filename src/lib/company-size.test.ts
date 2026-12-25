import { expect, test } from "bun:test";
import { companySizeFits, requestedCompanySize } from "./company-size";

const asked = (text: string) => requestedCompanySize([text]);

test("reads the size however a user writes it", () => {
  expect(asked("Founders of SaaS companies with 10-50 employees")).toEqual({ min: 10, max: 50 });
  expect(asked("Agencies, 20 to 200 staff")).toEqual({ min: 20, max: 200 });
  expect(asked("1,001 - 5,000 employees")).toEqual({ min: 1001, max: 5000 });
  expect(asked("1,500 to 5000 employees")).toEqual({ min: 1500, max: 5000 });
  expect(asked("companies with 11-50 or 51-200 employees")).toEqual({ min: 11, max: 200 });
  expect(asked("companies with 20 to 200 people")).toEqual({ min: 20, max: 200 });
});

test("reads several sizes, with or without spaces", () => {
  // Joined at the comma this was one company of 200,201 people, so the largest firms passed.
  expect(asked("firms with 51-200,201-500 employees")).toEqual({ min: 51, max: 500 });
  expect(asked("11-50,51-200,201-500 employees")).toEqual({ min: 11, max: 500 });
  expect(asked("501-1,000,1,001-5,000 employees")).toEqual({ min: 501, max: 5000 });
  expect(asked("11-50 employees in Germany, 51-200 employees in the UK")).toEqual({ min: 11, max: 200 });
  expect(requestedCompanySize(["Heads of Sales", "11-50 employees"])).toEqual({ min: 11, max: 50 });
  expect(asked("founded 2010-2020, 11-50 employees")).toEqual({ min: 11, max: 50 });
});

test("reads people as a company size when a company stands next to them", () => {
  for (const text of [
    "SaaS startups (11-50 people)", "software companies, 11-50 people", "Company size: 11-50 people",
    "organizations with 11-50 people", "companies that have 11-50 people", "11-50 people companies", "11-50-person startups",
  ]) expect([text, asked(text)]).toEqual([text, { min: 11, max: 50 }]);
});

test("a size somebody turns down is not the size asked for", () => {
  // The rule refused everyone at a larger company: exactly the people wanted.
  for (const text of [
    "Exclude companies with 1-10 employees", "Heads of Sales, not 1-10 employee startups",
    "No agencies or companies with 1-10 employees", "Companies with 1-10 employees are excluded",
  ]) expect([text, asked(text)]).toEqual([text, null]);
  expect(asked("Companies with 200-1000 employees, not 1-10 employees")).toEqual({ min: 200, max: 1000 });
  expect(asked("Exclude agencies. Companies with 11-50 employees")).toEqual({ min: 11, max: 50 });
  expect(requestedCompanySize(["Exclude agencies", "11-50 employees"])).toEqual({ min: 11, max: 50 });
  expect(asked("No agencies, freelancers, or companies with 1-10 employees")).toBeNull();
  // The last entry of an exclusion list is not a wish either.
  expect(asked("Heads of Sales. Exclude agencies, recruiters, 1-10 employee companies.")).toBeNull();
  expect(asked("Avoid enterprises, 1000-5000 employees")).toBeNull();
  expect(asked("Exclude small firms (agencies, 1-10 employees)")).toBeNull();
  expect(asked("SaaS companies (excluding agencies) with 11-50 employees")).toEqual({ min: 11, max: 50 });
});

test("a no to something else does not take the size away", () => {
  // Without a size, companies of every size came through and nobody was told.
  for (const text of [
    "Founders of B2B SaaS companies without a sales team, 11-50 employees", "No agencies, 11-50 employees",
    "US companies, not India, 11-50 employees", "Companies (not agencies) with 11-50 employees",
    "startups with a team of 11-50 employees",
  ]) expect([text, asked(text)]).toEqual([text, { min: 11, max: 50 }]);
});

test("a long list of ranges is read at once", () => {
  // Each further range doubled the time. Thirty stopped the whole server.
  for (const separator of [" ", "\n", ", "]) {
    const list = Array.from({ length: 40 }, (_, i) => `${i + 1}-${i + 2}`).join(separator);
    const startedAt = performance.now();
    expect(asked(list)).toBeNull();
    expect(performance.now() - startedAt).toBeLessThan(200);
    const exclusions = `exclude (a) ${"(b, avoid ".repeat(400)}`;
    expect(asked(`${exclusions}${list}`)).toBeNull();
    expect(performance.now() - startedAt).toBeLessThan(400);
    expect(asked(`${list} employees`)).toEqual({ min: 1, max: 41 });
  }
});

test("a team size, or the size of the user's own company, is not the size asked for", () => {
  expect(asked("Founders who manage a team of 5-20 people")).toBeNull();
  expect(asked("Sales managers who lead teams of 5-20 employees")).toBeNull();
  expect(asked("Heads of Sales who manage 5-20 staff")).toBeNull();
  expect(asked("Agencies that run events for 50 to 300 people")).toBeNull();
  expect(asked("We are a 10-20 employee agency looking for Heads of Sales")).toBeNull();
  expect(asked("We are looking for firms with 10-20 employees")).toEqual({ min: 10, max: 20 });
  expect(asked("Head of Sales, 10-15 years of experience")).toBeNull();
  expect(asked("")).toBeNull();
});

test("a range accepts the LinkedIn bands inside it", () => {
  // LinkedIn only has bands, so nobody ever matched "10-50" word for word.
  const fits = (min: number, max: number, band: string) =>
    companySizeFits({ min, max }, `Current company: Acme; LinkedIn company size: ${band} employees`);
  expect(fits(10, 50, "11-50")).toBe(true);
  expect(fits(20, 100, "11-50")).toBe(true);
  expect(fits(20, 100, "51-200")).toBe(true);
  expect(fits(10, 50, "2-10")).toBe(false);
  expect(fits(50, 200, "11-50")).toBe(false);
  expect(fits(10, 50, "201-500")).toBe(false);
  expect(fits(30, 40, "11-50")).toBe(true);
  expect(fits(5000, 20000, "10001+")).toBe(true);
  expect(fits(10, 200, "10001+")).toBe(false);
});

test("an unknown size is not a wrong size", () => {
  expect(companySizeFits({ min: 10, max: 50 }, "Current company: Acme; LinkedIn industry: Hotels")).toBeNull();
});
