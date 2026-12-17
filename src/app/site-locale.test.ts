import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pricingPlans } from "./pricing-plans";
import { createPageMetadata, defaultTitle, siteUrl } from "./seo";
import { ZH_PATHS, englishPathOf, localePath, otherLocalePath } from "./site-locale";
import { ZH, siteT } from "./site-messages";

const APP_DIR = import.meta.dir;

describe("links between the English and Chinese pages", () => {
  // A /zh link to a page that was never translated is a 404 for the visitor.
  test("only a translated page gets a /zh address", () => {
    expect(localePath("zh", "/")).toBe("/zh");
    expect(localePath("zh", "/pricing")).toBe("/zh/pricing");
    expect(localePath("zh", "/#features")).toBe("/zh#features");
    expect(localePath("zh", "/features")).toBe("/features");
    expect(localePath("zh", "/checkout?plan=solo")).toBe("/checkout?plan=solo");
    expect(localePath("zh", "#features")).toBe("#features");
    expect(localePath("en", "/pricing")).toBe("/pricing");
  });

  test("every page listed as translated has a page under /zh", () => {
    for (const path of ZH_PATHS) {
      const file = join(APP_DIR, "zh", path, "page.tsx");
      expect(existsSync(file), `${path} is in ZH_PATHS but ${file} is missing`).toBe(true);
    }
  });

  test("the language link lands on the same page, or the Chinese homepage", () => {
    expect(otherLocalePath("/")).toBe("/zh");
    expect(otherLocalePath("/pricing")).toBe("/zh/pricing");
    expect(otherLocalePath("/zh")).toBe("/");
    expect(otherLocalePath("/zh/pricing")).toBe("/pricing");
    // English only: there is no Chinese twin to open.
    expect(otherLocalePath("/blogs/some-post")).toBe("/zh");
    expect(englishPathOf("/zhongwen")).toBeNull();
  });

  // Search engines drop an hreflang pair unless both pages name each other.
  test("both versions of a page name the same language pair", () => {
    const en = createPageMetadata({ title: "t", description: "d", path: "/pricing" });
    const zh = createPageMetadata({ title: "t", description: "d", path: "/zh/pricing" });
    const pair = {
      "en-US": `${siteUrl}/pricing`,
      "zh-Hans": `${siteUrl}/zh/pricing`,
      "x-default": `${siteUrl}/pricing`,
    };
    expect(en.alternates?.languages).toEqual(pair);
    expect(zh.alternates?.languages).toEqual(pair);
    expect(zh.alternates?.canonical).toBe(`${siteUrl}/zh/pricing`);
    // An English-only page must not claim a Chinese version.
    const about = createPageMetadata({ title: "t", description: "d", path: "/about" });
    expect(about.alternates?.languages).toEqual({ "en-US": `${siteUrl}/about` });
  });
});

describe("Chinese copy", () => {
  function sourceText(dir: string): string {
    return readdirSync(dir, { withFileTypes: true })
      .map((entry) => {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) return sourceText(full);
        if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) return "";
        if (entry.name === "site-messages.ts") return "";
        return readFileSync(full, "utf8");
      })
      .join("\n");
  }

  const planStrings = pricingPlans.flatMap((plan) => [
    plan.name,
    plan.price,
    plan.cta,
    ...(plan.includes ? [plan.includes] : []),
    ...plan.features,
  ]);

  // The table is keyed by the English copy. When someone rewords the English,
  // the old key matches nothing and the Chinese page shows that line in
  // English without any error. This is the only place that notices.
  test("every key still matches English copy somewhere in the site", () => {
    const source = sourceText(APP_DIR);
    const derived = new Set([defaultTitle, ...planStrings]);
    const stale = Object.keys(ZH).filter((key) => !derived.has(key) && !source.includes(key));
    expect(stale).toEqual([]);
  });

  // Plan lines are built from the enforced plan limits, so a limit change
  // rewrites them. An untranslated line on a pricing card is a visible gap.
  test("every pricing card line has Chinese text", () => {
    const t = siteT("zh");
    const missing = planStrings.filter((text) => text !== "Pro" && !/^\$\d+\/month$/.test(text) && t(text) === text);
    expect(missing).toEqual([]);
  });

  test("the Chinese text follows the site rule against dashes", () => {
    const dashed = Object.values(ZH).filter((text) => /[—–]/.test(text));
    expect(dashed).toEqual([]);
  });

  test("English pages are not translated", () => {
    expect(siteT("en")("Pricing")).toBe("Pricing");
    expect(siteT("zh")("Pricing")).toBe("定价");
    expect(siteT("zh")("No such line")).toBe("No such line");
  });
});
