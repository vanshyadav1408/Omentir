import { isPublicMarketingPath } from "@/lib/public-marketing-path";

/** Languages the public site is written in. The product itself is English. */
export type SiteLocale = "en" | "zh";

/** Value for `lang` and `hreflang`. The Chinese pages are Simplified Chinese. */
export const SITE_LOCALE_TAG: Record<SiteLocale, string> = { en: "en", zh: "zh-Hans" };

/** Public addresses with no Chinese page: redirects, files, the CMS studio,
 *  the owner's analytics page, the landing page draft and the human check.
 *  The check must stay here: /zh/human-check itself needs the check, so a
 *  visitor in China would be sent back and forth forever. */
const NOT_TRANSLATED = new Set(["demo", "human-check", "new-landing", "page-markdown", "stats", "studio", "zh"]);

/** True for an English address that also exists in Chinese under /zh. That is
 *  every public marketing page: the homepage, pricing, the product pages and
 *  everything that comes from the CMS. The app, sign-in and files are English
 *  only, so a link to one of them stays as it is on a Chinese page. An address
 *  this accepts by mistake still works: /zh sends anything it cannot render to
 *  the English page (src/app/zh/[...path]/page.tsx). */
export function hasZh(path: string) {
  if (path === "/") return true;
  const first = path.split("/")[1] ?? "";
  if (NOT_TRANSLATED.has(first) || /\.[a-z0-9]+$/i.test(path)) return false;
  return isPublicMarketingPath(path);
}

/** Whether search engines are offered every Chinese page. Off: only the two
 *  pages translated by hand are, and the rest (machine translated) are served
 *  to visitors but marked noindex and left out of the language alternates.
 *  Turning this on roughly doubles the pages the site asks a search engine to
 *  index, so it is a decision, not a default. When it goes on, the sitemap
 *  (sitemap.ts) needs the Chinese addresses as well. */
const ALL_ZH_IN_SEARCH = false;
const ZH_IN_SEARCH = new Set(["/", "/pricing"]);

/** True when the Chinese page of the English `path` is meant to be indexed. */
export function zhInSearch(path: string) {
  return hasZh(path) && (ALL_ZH_IN_SEARCH || ZH_IN_SEARCH.has(path));
}

export type Translate = (text: string) => string;

/** `href` in `locale`. A page with no translation keeps its English address. */
export function localePath(locale: SiteLocale, href: string) {
  if (locale !== "zh" || !href.startsWith("/")) return href;
  const cut = href.search(/[?#]/);
  const path = cut === -1 ? href : href.slice(0, cut);
  if (!hasZh(path)) return href;
  return `/zh${path === "/" ? "" : path}${cut === -1 ? "" : href.slice(cut)}`;
}

/** The English page a /zh address translates; null for any other address. */
export function englishPathOf(pathname: string) {
  if (pathname === "/zh") return "/";
  return pathname.startsWith("/zh/") ? pathname.slice(3) : null;
}

/** Cookie holding the language a visitor picked with the language link. */
export const SITE_LANGUAGE_COOKIE = "site_lang";

/** Visitors from these countries get the Chinese page first: mainland China
 *  and Taiwan (ISO codes, as Cloudflare reports them in `cf-ipcountry`). */
const ZH_COUNTRIES = new Set(["CN", "TW"]);

/** The Chinese address to send a visitor to instead of the English `path`,
 *  or null to serve the page as asked. Only a visitor whose country reads
 *  Chinese is moved, and never one who picked English: the language link
 *  records that choice, so it wins over the country. */
export function chinesePathFor(path: string, country: string | null | undefined, chosen: string | null | undefined) {
  if (!country || !ZH_COUNTRIES.has(country.trim().toUpperCase())) return null;
  if (chosen === "en" || !hasZh(path)) return null;
  return localePath("zh", path);
}

/** Where the language link goes from `pathname`: the same page in the other
 *  language, or the Chinese homepage from a page that is English only. */
export function otherLocalePath(pathname: string) {
  return englishPathOf(pathname) ?? (hasZh(pathname) ? localePath("zh", pathname) : "/zh");
}
