// Downloads every published CMS document into content/cms/*.json, the copy a
// build reads and a server starts with. The folder is not in the repo: Sanity
// is the only home of the content. Six requests.
// Run before a build: bun scripts/export-cms.ts   (needs the Sanity project id and read token)
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CMS_FILES, fetchCmsFile } from "../src/lib/cms/snapshot-source";

const exported = await Promise.all(CMS_FILES.map(async (file) => ({ file, ...(await fetchCmsFile(file)) })));

// Without a valid token Sanity answers with empty lists. Write all or nothing.
const empty = exported.filter(({ rows }) => rows.length === 0).map(({ file }) => file);
if (empty.length > 0) throw new Error(`Sanity returned nothing for: ${empty.join(", ")}`);

const folder = join(import.meta.dir, "..", "content", "cms");
mkdirSync(folder, { recursive: true });
for (const { file, rows } of exported) {
  writeFileSync(join(folder, `${file}.json`), JSON.stringify(rows));
  console.log(file, rows.length);
}
