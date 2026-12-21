// Copies every Sanity image that content/cms/*.json uses into public/cms-images,
// so pages load their images from our server instead of Sanity's CDN.
// Files already on disk are skipped. export-cms.ts runs this after each export.
// Run: bun scripts/download-cms-images.ts
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const CMS = join(ROOT, "content", "cms");
const OUT = join(ROOT, "public", "cms-images");
mkdirSync(OUT, { recursive: true });

// Every image appears in the export as a resolved CDN URL; key them by file name.
const urls = new Map<string, string>();
for (const name of readdirSync(CMS).filter((file) => file.endsWith(".json"))) {
  const text = readFileSync(join(CMS, name), "utf8");
  for (const [url] of text.matchAll(/https:\/\/cdn\.sanity\.io\/images\/[^"?\s\\]+/g)) {
    urls.set(url.slice(url.lastIndexOf("/") + 1), url);
  }
}

const missing = [...urls].filter(([file]) => !existsSync(join(OUT, file)));
let bytes = 0;
for (const [file, url] of missing) {
  // Without an Accept header that names AVIF, Sanity turns AVIF files into JPEG.
  const response = await fetch(url, { headers: { accept: "image/avif,image/webp,*/*" } });
  if (!response.ok) throw new Error(`${response.status} for ${url}`);
  const type = response.headers.get("content-type") ?? "";
  const ext = file.slice(file.lastIndexOf(".") + 1);
  if (type !== `image/${ext === "jpg" ? "jpeg" : ext}`) throw new Error(`${url} came back as ${type}`);
  const body = Buffer.from(await response.arrayBuffer());
  writeFileSync(join(OUT, file), body);
  bytes += body.length;
}
console.log(`cms images: ${urls.size} used, ${missing.length} downloaded (${(bytes / 1e6).toFixed(1)} MB)`);
