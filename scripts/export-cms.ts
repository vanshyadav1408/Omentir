// One-off export: copies every published CMS document into content/cms/*.json
// so the site serves its pages from this repo instead of reading Sanity.
// Run: bun scripts/export-cms.ts   (needs NEXT_PUBLIC_SANITY_PROJECT_ID in .env.local)
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { client } from "../src/sanity/lib/client";
import {
  blogBySlugQuery,
  guideListQuery,
  helpListQuery,
  legalListQuery,
  seoPagesByFamilyQuery,
} from "../src/sanity/lib/queries";

const OUT = join(import.meta.dir, "..", "content", "cms");
mkdirSync(OUT, { recursive: true });

const fetchRows = <T>(query: string, params: Record<string, string> = {}) =>
  client.fetch<T[]>(query, params, { stega: false });

function write(name: string, rows: unknown[]) {
  writeFileSync(join(OUT, `${name}.json`), JSON.stringify(rows));
  console.log(name, rows.length);
}

// Same projection as blogBySlugQuery, over every post instead of one.
const allBlogsQuery = blogBySlugQuery
  .replace(' && slug.current == $slug][0]', '] | order(publishedDate desc)');
if (allBlogsQuery === blogBySlugQuery) throw new Error("blogBySlugQuery changed shape");

const families = await fetchRows<string>(`array::unique(*[_type == "seoPage"].family)`);
const seo: unknown[] = [];
for (const family of families.filter(Boolean)) {
  const rows = await fetchRows<Record<string, unknown>>(seoPagesByFamilyQuery, { family });
  for (const row of rows) seo.push({ ...row, family });
}
write("seo", seo);
write("blogs", await fetchRows(allBlogsQuery));
write("help", await fetchRows(helpListQuery));
write("guides", await fetchRows(guideListQuery));
write("legal", await fetchRows(legalListQuery));
write(
  "translations",
  await fetchRows(`*[_type == "pageTranslation"]{ locale, sourceType, family, slug, head, body }`)
);

// Images too, so pages never load them from Sanity.
await import("./download-cms-images.ts");
