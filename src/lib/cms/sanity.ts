import type { SeoFamily } from "@/app/seo-content/types";
import type { HelpPage } from "@/app/help/types";
import {
  mapBlogListItem,
  mapBlogPost,
  mapGuide,
  mapHelpDraft,
  mapLegalPage,
  mapSeoPage,
  withHelpRelated,
} from "./mappers";
import { loadCmsRows, type Row } from "./snapshot";
import { parseTranslationMap, type TranslationMap } from "./translation-units";
import type { CmsBlogPost, CmsGuidePage, CmsLegalPage, CmsSeoPage } from "./types";

const bySlug = (rows: Row[], slug: string) => rows.find((row) => row.slug === slug);

export async function fetchSeoPages(family: SeoFamily): Promise<CmsSeoPage[]> {
  return (await loadCmsRows("seo"))
    .filter((row) => row.family === family)
    .map((row) => mapSeoPage(row, family))
    .filter((page): page is CmsSeoPage => Boolean(page));
}

export async function fetchSeoPage(family: SeoFamily, slug: string): Promise<CmsSeoPage | undefined> {
  const row = (await loadCmsRows("seo")).find((r) => r.family === family && r.slug === slug);
  return mapSeoPage(row ?? null, family) ?? undefined;
}

export async function fetchBlogs(): Promise<Array<Omit<CmsBlogPost, "body" | "faqItems">>> {
  return (await loadCmsRows("blogs"))
    .map(mapBlogListItem)
    .filter((item): item is Omit<CmsBlogPost, "body" | "faqItems"> => Boolean(item));
}

export async function fetchBlog(slug: string): Promise<CmsBlogPost | undefined> {
  return mapBlogPost(bySlug(await loadCmsRows("blogs"), slug) ?? null) ?? undefined;
}

export async function fetchBlogSlugs(): Promise<string[]> {
  return (await loadCmsRows("blogs")).map((row) => row.slug).filter((slug): slug is string => typeof slug === "string" && Boolean(slug));
}

export async function fetchHelpPages(): Promise<HelpPage[]> {
  const drafts = (await loadCmsRows("help")).map(mapHelpDraft).filter((page): page is NonNullable<typeof page> => Boolean(page));
  return withHelpRelated(drafts);
}

export async function fetchHelpPage(slug: string): Promise<HelpPage | undefined> {
  const pages = await fetchHelpPages();
  return pages.find((page) => page.slug === slug);
}

export async function fetchGuides(): Promise<CmsGuidePage[]> {
  return (await loadCmsRows("guides")).map(mapGuide).filter((page): page is CmsGuidePage => Boolean(page));
}

export async function fetchGuide(slug: string): Promise<CmsGuidePage | undefined> {
  return mapGuide(bySlug(await loadCmsRows("guides"), slug) ?? null) ?? undefined;
}

export async function fetchGuideSlugs(): Promise<string[]> {
  return (await loadCmsRows("guides")).map((row) => row.slug).filter((slug): slug is string => typeof slug === "string" && Boolean(slug));
}

export async function fetchLegalPage(slug: string): Promise<CmsLegalPage | undefined> {
  return mapLegalPage(bySlug(await loadCmsRows("legal"), slug) ?? null) ?? undefined;
}

export async function fetchLegalPages(): Promise<CmsLegalPage[]> {
  return (await loadCmsRows("legal")).map(mapLegalPage).filter((page): page is CmsLegalPage => Boolean(page));
}

export type TranslatedType = "seoPage" | "blogPost" | "guide" | "helpArticle" | "legalPage";

async function translationRows(locale: string, sourceType: TranslatedType, family: string) {
  return (await loadCmsRows("translations")).filter(
    (row) => row.locale === locale && row.sourceType === sourceType && (row.family ?? "") === family
  );
}

/** Title and summary translations for every page of one kind, by slug. */
export async function fetchTranslationHeads(
  locale: string,
  sourceType: TranslatedType,
  family = ""
): Promise<Record<string, TranslationMap>> {
  const heads: Record<string, TranslationMap> = {};
  for (const row of await translationRows(locale, sourceType, family)) {
    if (typeof row.slug === "string" && row.slug) heads[row.slug] = parseTranslationMap(row.head as string | undefined);
  }
  return heads;
}

/** The whole translation of one page. Empty when it has none yet. */
export async function fetchTranslation(
  locale: string,
  sourceType: TranslatedType,
  slug: string,
  family = ""
): Promise<TranslationMap> {
  const row = (await translationRows(locale, sourceType, family)).find((r) => r.slug === slug);
  return parseTranslationMap(row?.head as string | undefined, row?.body as string | undefined);
}
