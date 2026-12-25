import { expect, mock, test } from "bun:test";

mock.module("server-only", () => ({}));
const { matchesTargetTitle } = await import("./ai");

const passes = (target: string, title: string) => matchesTargetTitle(title, [target]);

test("an agent asking for founders gets the people who run a company, however they write it", () => {
  // These agents used to refuse every plain "CEO".
  for (const title of ["CEO", "C.E.O. at Acme", "Chief Executive Officer", "Co-Founder", "Founder & CEO", "Owner", "President", "Managing Director", "Managing Partner", "Executive Director at Acme"]) {
    for (const target of ["Founder", "CEO", "Owner", "Business Owner", "Startup Founder", "Founder & CEO"]) {
      expect(`${target} <- ${title}: ${passes(target, title)}`).toBe(`${target} <- ${title}: true`);
    }
  }
});

test("a manager is not a founder", () => {
  // Real agents asking for Founder and CEO were filled with these.
  for (const title of [
    "Business Development Manager",
    "Head of Business Development",
    "Marketing Manager",
    "Store Manager",
    "Head of HR",
    "Vice President of Sales",
    "Product Owner",
    "Account Executive | 3x President's Club",
    "Executive Director of Marketing",
    "Non-Executive Director",
  ]) {
    for (const target of ["Founder", "Owner", "President", "CEO"]) {
      expect(`${target} <- ${title}: ${passes(target, title)}`).toBe(`${target} <- ${title}: false`);
    }
  }
});

test("the owner of one kind of business is not every founder", () => {
  // Agency Owner took in every CEO of anything, and the day's views went to them.
  expect(passes("Agency Owner", "Owner, Bright Marketing Agency")).toBe(true);
  expect(passes("Gym Owner", "Gym Owner & Coach")).toBe(true);
  expect(passes("Agency Owner", "CEO at Acme")).toBe(false);
  expect(passes("Restaurant Owner", "Co-Founder & CTO")).toBe(false);
  // The head of a law firm, not of a company.
  expect(passes("Managing Partner", "Managing Partner at Smith Legal")).toBe(true);
  expect(passes("Managing Partner", "CEO at Acme")).toBe(false);
});

test("a target with two ranks in one text takes both", () => {
  // Small British firms: "Director at Smith & Sons Ltd" runs the company.
  for (const [target, title] of [
    ["Owner/Director", "Director at Smith & Sons Ltd"],
    ["Owner/Director", "Owner, Smith & Sons"],
    ["Founder & Director", "Director, Acme Plumbing Ltd"],
    ["President/VP", "VP at Acme"],
    ["VPs", "Vice President, Partnerships"],
    ["Vice Presidents", "VP Sales"],
  ]) expect(`${target} <- ${title}: ${passes(target, title)}`).toBe(`${target} <- ${title}: true`);
  expect(passes("Owner/Director", "Marketing Manager")).toBe(false);
});

test("a chief title asks for that chief, not for everyone in the department", () => {
  for (const [chief, others] of [
    ["CMO", ["Marketing Manager", "Head of Marketing", "Marketing Intern"]],
    ["CRO", ["Sales Development Representative", "Head of Sales"]],
    ["COO", ["Operations Manager"]],
    ["CPO", ["Product Manager", "Recruiter"]],
    ["CHRO", ["Talent Partner"]],
  ] as const) {
    for (const title of others) expect(`${chief} <- ${title}: ${passes(chief, title)}`).toBe(`${chief} <- ${title}: false`);
  }
});

test("the short and the long form of a chief title are the same job", () => {
  for (const [short, long] of [
    ["CFO", "Chief Financial Officer"],
    ["CTO", "Chief Technology Officer"],
    ["COO", "Chief Operating Officer"],
    ["CMO", "Chief Marketing Officer"],
    ["CRO", "Chief Revenue Officer"],
    ["CISO", "Chief Information Security Officer"],
    ["CHRO", "Chief Human Resources Officer"],
    ["CPO", "Chief Product Officer"],
    ["CPO", "Chief People Officer"],
    ["CHRO", "Chief People Officer"],
    ["CDO", "Chief Data Officer"],
    ["CDO", "Chief Digital Officer"],
    ["CCO", "Chief Commercial Officer"],
    ["CCO", "Chief Customer Officer"],
    ["CSO", "Chief Strategy Officer"],
    ["CGO", "Chief Growth Officer"],
  ]) {
    expect(`${short}: ${passes(short, long)} ${passes(long, short)}`).toBe(`${short}: true true`);
  }
  expect(passes("Head of Marketing", "CMO")).toBe(true);
  expect(passes("CFO", "Chief Marketing Officer")).toBe(false);
});

test("a written-out chief title still answers the head of the same area", () => {
  // Reading it as the short form alone lost the word the two have in common.
  for (const [chief, head] of [
    ["Chief Technology Officer", "Head of Technology"],
    ["Chief Financial Officer", "Financial Director"],
    ["Chief Information Security Officer", "Head of Security"],
    ["Chief Information Officer", "Director of Information Technology"],
  ]) {
    expect(`${head}: ${passes(chief, head)} ${passes(head, chief)}`).toBe(`${head}: true true`);
  }
  // A "COO" passed here, the same title written out did not.
  expect(passes("Head of Operations", "Chief Operating Officer")).toBe(true);
  // "CPO" is product or people. Written out, there is no doubt.
  expect(passes("Head of People", "Chief Product Officer")).toBe(false);
  expect(passes("Head of Strategy", "Chief Security Officer")).toBe(false);
  expect(passes("Head of Product", "Chief Product Officer")).toBe(true);
  expect(passes("Chief Executive Officer", "Account Executive")).toBe(false);
});

test("one of two company heads is enough", () => {
  expect(passes("Founder or CEO", "Founder at Acme")).toBe(true);
  expect(passes("Founder or CEO", "Marketing Manager")).toBe(false);
});

test("a target that is only a rank asks for that rank", () => {
  expect(passes("Director", "Director of Sales")).toBe(true);
  expect(passes("Vice President", "VP Engineering")).toBe(true);
  expect(passes("Director", "Marketing Manager")).toBe(false);
  expect(passes("Product Owner", "Founder")).toBe(false);
});

test("a title in another script matches itself", () => {
  // The words were read as Latin letters only, so these agents never found anyone.
  for (const title of ["Директор по продажам", "销售总监", "営業部長", "영업 이사", "مدير المبيعات", "מנהל מכירות", "Διευθυντής Πωλήσεων"]) {
    expect(`${title}: ${passes(title, `${title} | Acme`)}`).toBe(`${title}: true`);
  }
  expect(passes("销售总监", "市场经理")).toBe(false);
  expect(passes("Geschäftsführer", "Geschäftsführerin bei Acme")).toBe(true);
});

test("related work still counts, unrelated work does not", () => {
  expect(passes("Head of Sales", "Sales Development Representative")).toBe(true);
  expect(passes("Head of Sales", "Marketing Manager")).toBe(false);
  expect(matchesTargetTitle("Dispatcher", ["Dispatch Manager"], ["dispatch"])).toBe(true);
});
