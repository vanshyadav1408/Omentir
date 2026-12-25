import { expect, test } from "bun:test";
import { buildStealProductTerms } from "./steal-customers-targeting";
import type { ProductProfile } from "./server/types";

const terms = (profile: Partial<ProductProfile>) =>
  buildStealProductTerms({ profile: profile as ProductProfile });

test("a company name does not take the product's own words with it", () => {
  expect(terms({ companyName: "Salesforce", description: "Sales software for small teams in retail" })).toContain("sales");
});

test("the seller's brand is not a product word, because no competitor post mentions it", () => {
  const found = terms({ companyName: "Acme", description: "Acme writes cold emails for busy founders" });
  expect(found).not.toContain("acme");
  expect(found).toContain("emails");
});

test("CRM and SEO name a product, other three-letter words are filler that matches any comment", () => {
  const found = terms({ keywords: ["crm"], description: "SEO help for the web team of a shop" });
  expect(found).toContain("crm");
  expect(found).toContain("seo");
  expect(found).not.toContain("web");
});

test("a product described in another script still has product words", () => {
  expect(terms({ keywords: ["客户管理"] })).toContain("客户管理");
});

test("hiring and culture said in passing do not name the product, a typed keyword does", () => {
  // Otherwise every job advert and team photo of a competitor is read.
  const passing = terms({ description: "Payroll software for teams that are hiring and care about culture" });
  expect(passing).toContain("payroll");
  expect(passing).not.toContain("hiring");
  expect(passing).not.toContain("culture");
  expect(terms({ keywords: ["hiring"], description: "Finds engineers" })).toContain("hiring");
});
