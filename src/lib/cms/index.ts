import { isSanityConfigured } from "@/sanity/env";
import { HELP_CLUSTER_ORDER, type HelpCluster, type HelpPage } from "@/app/help/types";
import { liveSeoPages, type SeoFamily } from "@/app/seo-content/types";
import { getRequestLocale } from "@/app/site-locale-request";
import {
  fetchBlog,
  fetchBlogSlugs,
  fetchBlogs,
  fetchGuide,
  fetchGuideSlugs,
  fetchGuides,
  fetchHelpPage,
  fetchHelpPages,
  fetchLegalPage,
  fetchLegalPages,
  fetchSeoPage,
  fetchSeoPages,
  fetchTranslation,
  fetchTranslationHeads,
  type TranslatedType,
} from "./sanity";
import { applyUnits } from "./translation-units";
import type { BlogItem, CmsBlogPost, CmsGuidePage, CmsLegalPage, CmsSeoPage } from "./types";

export { isSanityConfigured };
export type { CmsBlogPost, CmsGuidePage, CmsLegalPage, CmsSeoPage };

export function isBlogLive(
  blog: Pick<BlogItem, "publishedDate">,
  now: Date = new Date()
): boolean {
  const published = new Date(`${blog.publishedDate} UTC`);
  if (Number.isNaN(published.getTime())) return false;
  return published.getTime() <= now.getTime();
}

async function fromSanity<T>(load: () => Promise<T>, empty: T): Promise<T> {
  if (!isSanityConfigured()) return empty;
  try {
    return await load();
  } catch (error) {
    console.error("Sanity CMS fetch failed", error);
    return empty;
  }
}

// Every reader below answers in the language of the page being rendered (see
// site-locale-request.ts), so a page file asks for content the same way in
// English and in Chinese. A page with no translation yet comes back in
// English: a list gets each page's title and summary, one page gets all of it.
// So does a page whose translation could not be read: the English page is
// already in hand, and showing it beats showing nothing.

function noTranslation(error: unknown): Record<string, never> {
  console.error("Sanity translation fetch failed", error);
  return {};
}

async function inPageLanguage<T extends { slug: string }>(
  pages: T[],
  sourceType: TranslatedType,
  family = ""
): Promise<T[]> {
  const locale = getRequestLocale();
  if (locale === "en" || pages.length === 0) return pages;
  const heads = await fetchTranslationHeads(locale, sourceType, family).catch(noTranslation);
  return pages.map((page) => applyUnits(page, heads[page.slug] ?? {}));
}

async function pageInPageLanguage<T extends { slug: string }>(
  page: T | undefined,
  sourceType: TranslatedType,
  family = ""
): Promise<T | undefined> {
  const locale = getRequestLocale();
  if (locale === "en" || !page) return page;
  return applyUnits(page, await fetchTranslation(locale, sourceType, page.slug, family).catch(noTranslation));
}

export async function getSeoPages(family: SeoFamily): Promise<CmsSeoPage[]> {
  return fromSanity(async () => inPageLanguage(await fetchSeoPages(family), "seoPage", family), []);
}

export async function getSeoPage(family: SeoFamily, slug: string): Promise<CmsSeoPage | undefined> {
  return fromSanity(async () => pageInPageLanguage(await fetchSeoPage(family, slug), "seoPage", family), undefined);
}

export async function getSeoSlugs(family: SeoFamily): Promise<string[]> {
  const pages = await getSeoPages(family);
  return pages.map((page) => page.slug);
}

export async function getBlogs(): Promise<Array<Omit<CmsBlogPost, "body" | "faqItems">>> {
  return fromSanity(async () => inPageLanguage(await fetchBlogs(), "blogPost"), []);
}

export async function getLiveBlogs(now?: Date) {
  const blogs = await getBlogs();
  return blogs.filter((blog) => isBlogLive(blog, now));
}

export async function getBlog(slug: string): Promise<CmsBlogPost | undefined> {
  if (!isSanityConfigured()) return undefined;
  try {
    const post = await fetchBlog(slug);
    if (post && post.body.length > 0) return pageInPageLanguage(post, "blogPost");
    return undefined;
  } catch (error) {
    console.error("Sanity blog fetch failed", error);
    return undefined;
  }
}

export async function getBlogSlugs(): Promise<string[]> {
  return fromSanity(() => fetchBlogSlugs(), []);
}

export async function getHelpPages(): Promise<HelpPage[]> {
  return fromSanity(async () => {
    const english = await fetchHelpPages();
    const pages = await inPageLanguage(english, "helpArticle");
    if (pages === english) return english;
    // A related link is labelled with the other article's question, so it
    // follows that article's translation.
    const questions = new Map(pages.map((page) => [`/help/${page.slug}`, page.question]));
    return pages.map((page) => ({
      ...page,
      related: page.related.map((link) => ({ ...link, label: questions.get(link.href) ?? link.label })),
    }));
  }, []);
}

export async function getHelpPage(slug: string): Promise<HelpPage | undefined> {
  if (getRequestLocale() === "en") return fromSanity(() => fetchHelpPage(slug), undefined);
  const pages = await getHelpPages();
  return fromSanity(() => pageInPageLanguage(pages.find((page) => page.slug === slug), "helpArticle"), undefined);
}

export async function getHelpSlugs(): Promise<string[]> {
  const pages = await getHelpPages();
  return pages.map((page) => page.slug);
}

export function groupedHelp(pages: HelpPage[]) {
  return HELP_CLUSTER_ORDER.map((cluster) => ({
    cluster,
    pages: pages.filter((page) => page.cluster === cluster),
  })).filter((group) => group.pages.length > 0);
}

export async function getGuides(): Promise<CmsGuidePage[]> {
  return fromSanity(async () => inPageLanguage(await fetchGuides(), "guide"), []);
}

export async function getGuide(slug: string): Promise<CmsGuidePage | undefined> {
  return fromSanity(async () => pageInPageLanguage(await fetchGuide(slug), "guide"), undefined);
}

export async function getGuideSlugs(): Promise<string[]> {
  return fromSanity(() => fetchGuideSlugs(), []);
}

export async function getLegalPage(slug: string): Promise<CmsLegalPage | undefined> {
  return fromSanity(async () => pageInPageLanguage(await fetchLegalPage(slug), "legalPage"), undefined);
}

export async function getLegalPages(): Promise<CmsLegalPage[]> {
  return fromSanity(async () => inPageLanguage(await fetchLegalPages(), "legalPage"), []);
}

export { liveSeoPages };
export type { BlogItem, HelpCluster, SeoFamily };
