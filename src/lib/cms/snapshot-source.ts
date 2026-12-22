import { client } from "@/sanity/lib/client";
import {
  blogListQuery,
  guideListQuery,
  helpListQuery,
  legalListQuery,
  seoListQuery,
  translationListQuery,
} from "@/sanity/lib/queries";

export type Row = Record<string, unknown>;

/** Which edit of a content type we hold: any publish, change or delete moves it. */
export type CmsVersion = { count: number; updatedAt: string | null };

const SOURCES = {
  seo: { type: "seoPage", query: seoListQuery },
  blogs: { type: "blogPost", query: blogListQuery },
  help: { type: "helpArticle", query: helpListQuery },
  guides: { type: "guide", query: guideListQuery },
  legal: { type: "legalPage", query: legalListQuery },
  translations: { type: "pageTranslation", query: translationListQuery },
} as const;

export type CmsFile = keyof typeof SOURCES;
export const CMS_FILES = Object.keys(SOURCES) as CmsFile[];

const versionOf = (file: CmsFile) => {
  const type = SOURCES[file].type;
  return `{ "count": count(*[_type == "${type}"]), "updatedAt": *[_type == "${type}"] | order(_updatedAt desc)[0]._updatedAt }`;
};

function read<T>(query: string): Promise<T> {
  return client.fetch<T>(query, {}, { stega: false, signal: AbortSignal.timeout(30_000) });
}

/** One request that says whether anything changed, for every content type. */
export function fetchCmsVersions(): Promise<Record<CmsFile, CmsVersion>> {
  return read(`{ ${CMS_FILES.map((file) => `"${file}": ${versionOf(file)}`).join(", ")} }`);
}

/**
 * Every document of one type, in one request. The version comes in the same
 * answer as the rows, so rows from a CDN copy that is a moment behind are never
 * filed under the newer version.
 */
export function fetchCmsFile(file: CmsFile): Promise<{ version: CmsVersion; rows: Row[] }> {
  return read(`{ "version": ${versionOf(file)}, "rows": ${SOURCES[file].query} }`);
}
