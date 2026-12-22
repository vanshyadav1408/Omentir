// Copies every published CMS document into content/cms/*.json, the copy that
// builds read and the site falls back to. Six requests.
// Run: bun scripts/export-cms.ts   (needs the Sanity project id and read token)
//
// --deploy: what the deploy workflow runs before its build. It does nothing
// while SANITY_LIVE is off, so repo-only edits are not overwritten.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { SANITY_LIVE } from "../src/lib/cms/sanity-live";
import { CMS_FILES, fetchCmsFile } from "../src/lib/cms/snapshot-source";

if (process.argv.includes("--deploy") && !SANITY_LIVE) {
  console.log("SANITY_LIVE is off: building from the committed content/cms files");
  process.exit(0);
}

const exported = await Promise.all(CMS_FILES.map(async (file) => ({ file, ...(await fetchCmsFile(file)) })));

// Without a valid token Sanity answers with empty lists. Write all or nothing.
const empty = exported.filter(({ rows }) => rows.length === 0).map(({ file }) => file);
if (empty.length > 0) throw new Error(`Sanity returned nothing for: ${empty.join(", ")}`);

for (const { file, rows } of exported) {
  writeFileSync(join(import.meta.dir, "..", "content", "cms", `${file}.json`), JSON.stringify(rows));
  console.log(file, rows.length);
}

// Images too, so pages never load them from Sanity.
await import("./download-cms-images.ts");
