import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pricingPlans } from "./pricing-plans";
import { createPageMetadata, defaultTitle, siteUrl } from "./seo";
import { chinesePathFor, englishPathOf, hasZh, localePath, otherLocalePath, zhInSearch } from "./site-locale";
import CLIENT_ZH from "./site-messages.client.zh.json";
import AUTO_ZH from "./site-messages.zh.json";
import { ZH_ROUTES, matchZhRoute } from "./zh/routes";
import { ZH, siteT } from "./site-messages";
import { CHRISTMAS_OFFER_ENDS_AT, atTodaysPrice } from "@/lib/whop-plan-selection";

const APP_DIR = import.meta.dir;

/** Every `page.tsx` under src/app as a route ("blogs/[slug]"). */
function pageRoutes(dir: string, route = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) {
      // A folder in brackets groups routes without being part of the address.
      const segment = /^\(.*\)$/.test(entry.name) ? "" : entry.name;
      return pageRoutes(join(dir, entry.name), [route, segment].filter(Boolean).join("/"));
    }
    return entry.name === "page.tsx" ? [route] : [];
  });
}

describe("links between the English and Chinese pages", () => {
  // The app, sign-in and files are English only. A /zh link to one of them
  // would bounce the visitor through a redirect, or 404.
  test("public pages get a /zh address and the app does not", () => {
    expect(localePath("zh", "/")).toBe("/zh");
    expect(localePath("zh", "/pricing")).toBe("/zh/pricing");
    expect(localePath("zh", "/#features")).toBe("/zh#features");
    expect(localePath("zh", "/features")).toBe("/zh/features");
    expect(localePath("zh", "/blogs/some-post?ref=x")).toBe("/zh/blogs/some-post?ref=x");
    expect(localePath("zh", "/some-guide")).toBe("/zh/some-guide");
    for (const english of ["/login", "/signup", "/overview", "/checkout?plan=solo", "/llms.txt", "/agents.md", "/zh/pricing", "#features", "https://example.com/pricing"]) {
      expect(localePath("zh", english)).toBe(english);
    }
    expect(localePath("en", "/pricing")).toBe("/pricing");
  });

  // /zh/<anything> renders through one route and a list of pages
  // (zh/routes.ts). A public page missing from that list would quietly send
  // its Chinese visitors to English, so a new page has to be added to it.
  test("every public page is served under /zh", () => {
    const own = new Set(["", "pricing"]);
    const missing = pageRoutes(APP_DIR)
      .filter((route) => !route.startsWith("zh") && !own.has(route))
      .filter((route) => hasZh(`/${route.replace(/\[[^\]]+\]/g, "x")}`))
      .filter((route) => !(route in ZH_ROUTES));
    expect(missing).toEqual([]);
    for (const route of own) {
      expect(existsSync(join(APP_DIR, "zh", route, "page.tsx")), `zh/${route}/page.tsx`).toBe(true);
    }
  });

  test("every /zh route points at a page that exists", () => {
    const gone = Object.keys(ZH_ROUTES).filter((route) => !existsSync(join(APP_DIR, route, "page.tsx")));
    expect(gone).toEqual([]);
  });

  test("a /zh address resolves to its page and its slug", () => {
    expect(matchZhRoute(["about"])?.route).toBe("about");
    expect(matchZhRoute(["blogs", "cold-messages"])).toMatchObject({ route: "blogs/[slug]", params: { slug: "cold-messages" } });
    // One segment with no page of its own is a CMS guide.
    expect(matchZhRoute(["cold-message-guide"])).toMatchObject({ route: "[slug]", params: { slug: "cold-message-guide" } });
    expect(matchZhRoute(["blogs", "a", "b"])).toBeNull();
  });

  test("the language link lands on the same page, or the Chinese homepage", () => {
    expect(otherLocalePath("/")).toBe("/zh");
    expect(otherLocalePath("/pricing")).toBe("/zh/pricing");
    expect(otherLocalePath("/blogs/some-post")).toBe("/zh/blogs/some-post");
    expect(otherLocalePath("/zh")).toBe("/");
    expect(otherLocalePath("/zh/pricing")).toBe("/pricing");
    expect(otherLocalePath("/zh/blogs/some-post")).toBe("/blogs/some-post");
    // English only: there is no Chinese twin to open.
    expect(otherLocalePath("/login")).toBe("/zh");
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
  });

  // The machine-translated pages are for visitors. Until someone decides to
  // offer them to search engines, an English page must not point a crawler at
  // one, or the site would be asking Google to index about a thousand
  // machine-translated pages at once.
  test("a machine-translated page is not advertised to search engines", () => {
    expect(zhInSearch("/")).toBe(true);
    expect(zhInSearch("/pricing")).toBe(true);
    expect(zhInSearch("/blogs/some-post")).toBe(false);
    expect(zhInSearch("/login")).toBe(false);
    const about = createPageMetadata({ title: "t", description: "d", path: "/about" });
    expect(about.alternates?.languages).toEqual({ "en-US": `${siteUrl}/about` });
  });
});

describe("Chinese for visitors in China and Taiwan", () => {
  test("a first visit from either country goes to the Chinese page", () => {
    expect(chinesePathFor("/", "CN", undefined)).toBe("/zh");
    expect(chinesePathFor("/pricing", "TW", undefined)).toBe("/zh/pricing");
    expect(chinesePathFor("/blogs/some-post", "cn", null)).toBe("/zh/blogs/some-post");
  });

  test("other countries, and requests with no country, get the page they asked for", () => {
    for (const country of ["US", "IN", "HK", "JP", "", null, undefined]) {
      expect(chinesePathFor("/pricing", country, undefined)).toBeNull();
    }
  });

  // Without this a visitor in China who clicks "English" is sent straight
  // back to Chinese on every page, with no way out.
  test("a visitor who picked English stays on English", () => {
    expect(chinesePathFor("/pricing", "CN", "en")).toBeNull();
    expect(chinesePathFor("/pricing", "CN", "zh")).toBe("/zh/pricing");
  });

  // Signing in must work from anywhere, and a Chinese page must not loop.
  test("the app, sign-in and the Chinese pages themselves are never redirected", () => {
    for (const path of ["/login", "/signup", "/overview", "/api/health", "/zh", "/zh/pricing", "/llms.txt"]) {
      expect(chinesePathFor(path, "CN", undefined)).toBeNull();
    }
  });

  // /zh/human-check needs the check itself, so sending a visitor there loops
  // between the two addresses and nobody in China can open the site.
  test("the human check page is never redirected to Chinese", () => {
    for (const country of ["CN", "TW"]) expect(chinesePathFor("/human-check", country, undefined)).toBeNull();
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
    ...(plan.intro ? [plan.intro.term, plan.intro.label, plan.intro.ends].filter((line) => line !== undefined) : []),
    ...(plan.includes ? [plan.includes] : []),
    ...plan.features,
  ]);

  // The table is keyed by the English copy. When someone rewords the English,
  // the old key matches nothing and the Chinese page shows that line in
  // English without any error. This is the only place that notices.
  test("every key still matches English copy somewhere in the site", () => {
    const source = sourceText(APP_DIR);
    // Lines at the regular price are made from the offer's lines once it ends.
    const afterOffer = Object.keys(ZH)
      .map((key) => [key, atTodaysPrice(key, new Date(CHRISTMAS_OFFER_ENDS_AT))])
      .filter(([key, regular]) => regular !== key)
      .map(([, regular]) => regular);
    const derived = new Set([defaultTitle, ...planStrings, ...afterOffer]);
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
    const all = [...Object.values(ZH), ...Object.values(AUTO_ZH), ...Object.values(CLIENT_ZH)];
    expect(all.filter((text) => /[—–]/.test(text))).toEqual([]);
  });

  // A "{0}" in a line stands for a link or a number on the page. A generated
  // translation that lost one would drop that element.
  test("generated text keeps every slot of its English line", () => {
    const slots = (text: string) => (text.match(/\{\d+\}/g) ?? []).sort().join();
    const broken = Object.entries({ ...AUTO_ZH, ...CLIENT_ZH }).filter(([english, zh]) => slots(english) !== slots(zh));
    expect(broken).toEqual([]);
  });

  test("English pages are not translated", () => {
    expect(siteT("en")("Pricing")).toBe("Pricing");
    expect(siteT("zh")("Pricing")).toBe("定价");
    expect(siteT("zh")("No such line")).toBe("No such line");
  });
});
