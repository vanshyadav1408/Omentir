import { readFileSync } from "node:fs";
import { join } from "node:path";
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
import { parseTranslationMap, type TranslationMap } from "./translation-units";
import type { CmsBlogPost, CmsGuidePage, CmsLegalPage, CmsSeoPage } from "./types";

// TEMPORARY, December 2026: the Sanity plan's API quota is used up until it
// resets on 1 January 2027, so the site reads no Sanity data at all. To go back,
// `git revert` the commit "Serve every CMS page and image from the repo until
// Sanity's quota resets"; it holds the whole move and nothing else.
//
// Content lives in content/cms/*.json, copied out of Sanity by
// scripts/export-cms.ts. Each file holds the same rows the old GROQ queries
// returned, so the mappers below are unchanged. Files are read once per
// process: a deploy restarts the server, so content changes ship with a deploy.
type Row = Record<string, unknown>;
const files = new Map<string, Row[]>();

function load(name: string): Row[] {
  let rows = files.get(name);
  if (!rows) {
    rows = JSON.parse(readFileSync(join(process.cwd(), "content", "cms", `${name}.json`), "utf8")) as Row[];
    files.set(name, rows);
  }
  return rows;
}

const bySlug = (rows: Row[], slug: string) => rows.find((row) => row.slug === slug);

export async function fetchSeoPages(family: SeoFamily): Promise<CmsSeoPage[]> {
  return load("seo")
    .filter((row) => row.family === family)
    .map((row) => mapSeoPage(row, family))
    .filter((page): page is CmsSeoPage => Boolean(page));
}

export async function fetchSeoPage(family: SeoFamily, slug: string): Promise<CmsSeoPage | undefined> {
  const row = load("seo").find((r) => r.family === family && r.slug === slug);
  return mapSeoPage(row ?? null, family) ?? undefined;
}

export async function fetchBlogs(): Promise<Array<Omit<CmsBlogPost, "body" | "faqItems">>> {
  return load("blogs")
    .map(mapBlogListItem)
    .filter((item): item is Omit<CmsBlogPost, "body" | "faqItems"> => Boolean(item));
}

export async function fetchBlog(slug: string): Promise<CmsBlogPost | undefined> {
  return mapBlogPost(bySlug(load("blogs"), slug) ?? null) ?? undefined;
}

export async function fetchBlogSlugs(): Promise<string[]> {
  return load("blogs").map((row) => row.slug).filter((slug): slug is string => typeof slug === "string" && Boolean(slug));
}

export async function fetchHelpPages(): Promise<HelpPage[]> {
  const drafts = load("help").map(mapHelpDraft).filter((page): page is NonNullable<typeof page> => Boolean(page));
  return withHelpRelated(drafts);
}

export async function fetchHelpPage(slug: string): Promise<HelpPage | undefined> {
  const pages = await fetchHelpPages();
  return pages.find((page) => page.slug === slug);
}

export async function fetchGuides(): Promise<CmsGuidePage[]> {
  return load("guides").map(mapGuide).filter((page): page is CmsGuidePage => Boolean(page));
}

export async function fetchGuide(slug: string): Promise<CmsGuidePage | undefined> {
  return mapGuide(bySlug(load("guides"), slug) ?? null) ?? undefined;
}

export async function fetchGuideSlugs(): Promise<string[]> {
  return load("guides").map((row) => row.slug).filter((slug): slug is string => typeof slug === "string" && Boolean(slug));
}

export async function fetchLegalPage(slug: string): Promise<CmsLegalPage | undefined> {
  return mapLegalPage(bySlug(load("legal"), slug) ?? null) ?? undefined;
}

export async function fetchLegalPages(): Promise<CmsLegalPage[]> {
  return load("legal").map(mapLegalPage).filter((page): page is CmsLegalPage => Boolean(page));
}

export type TranslatedType = "seoPage" | "blogPost" | "guide" | "helpArticle" | "legalPage";

function translationRows(locale: string, sourceType: TranslatedType, family: string) {
  return load("translations").filter(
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
  for (const row of translationRows(locale, sourceType, family)) {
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
  const row = translationRows(locale, sourceType, family).find((r) => r.slug === slug);
  return parseTranslationMap(row?.head as string | undefined, row?.body as string | undefined);
}
