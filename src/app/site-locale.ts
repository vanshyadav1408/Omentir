/** Languages the public site is written in. The product itself is English. */
export type SiteLocale = "en" | "zh";

/** Value for `lang` and `hreflang`. The Chinese pages are Simplified Chinese. */
export const SITE_LOCALE_TAG: Record<SiteLocale, string> = { en: "en", zh: "zh-Hans" };

/** English pages that also exist in Chinese, under /zh. Every other page is
 *  English only, so a link to it stays as it is on a Chinese page. */
export const ZH_PATHS: ReadonlySet<string> = new Set(["/", "/pricing"]);

export type Translate = (text: string) => string;

/** `href` in `locale`. A page with no translation keeps its English address. */
export function localePath(locale: SiteLocale, href: string) {
  if (locale !== "zh" || !href.startsWith("/")) return href;
  const cut = href.search(/[?#]/);
  const path = cut === -1 ? href : href.slice(0, cut);
  if (!ZH_PATHS.has(path)) return href;
  return `/zh${path === "/" ? "" : path}${cut === -1 ? "" : href.slice(cut)}`;
}

/** The English page a /zh address translates; null for any other address. */
export function englishPathOf(pathname: string) {
  if (pathname === "/zh") return "/";
  return pathname.startsWith("/zh/") ? pathname.slice(3) : null;
}

/** Where the language link goes from `pathname`: the same page in the other
 *  language, or the Chinese homepage from a page that is English only. */
export function otherLocalePath(pathname: string) {
  return englishPathOf(pathname) ?? (ZH_PATHS.has(pathname) ? localePath("zh", pathname) : "/zh");
}
