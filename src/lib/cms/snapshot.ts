import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { unstable_cache } from "next/cache";
import { isSanityConfigured } from "@/sanity/env";
import { fetchCmsFile, fetchCmsVersions, type CmsFile, type CmsVersion, type Row } from "./snapshot-source";

export type { Row };

// All CMS content sits in this process's memory, and pages read it from there,
// so a page view, a crawler or a build costs no Sanity request.
//
// In December 2026 the site asked Sanity for each page on its own: about 1,340
// requests per build, plus one per page every 5 minutes for crawlers. That used
// up the plan's 250k monthly requests, and pages then went missing. Now the
// running server asks one question every 5 minutes ("did anything change?") and
// downloads a content type, in one request, only when it did.
//
// Sanity is the only home of the content. content/cms/*.json is a download of
// it that scripts/export-cms.ts makes before a build, not a file in the repo.
// It is what a build reads, what a server starts with, and what the site keeps
// showing when Sanity does not answer.

type Held = { version: CmsVersion | null; rows: Row[] };
type Store = { id: string; held: Map<CmsFile, Held>; syncing: Promise<void> | null };

// On globalThis so every route bundle shares one copy. The id keeps a restarted
// server from trusting a check the previous process made.
const globals = globalThis as typeof globalThis & { omentirCms?: Store };
const store: Store = (globals.omentirCms ??= { id: randomUUID(), held: new Map(), syncing: null });

function fromDisk(file: CmsFile): Held {
  const path = join(process.cwd(), "content", "cms", `${file}.json`);
  // No download on this machine (a fresh checkout, or a self-hosted copy with
  // no Sanity project): start empty, and the first check fills it from Sanity.
  if (!existsSync(path)) return { version: null, rows: [] };
  return { version: null, rows: JSON.parse(readFileSync(path, "utf8")) as Row[] };
}

function held(file: CmsFile): Held {
  let entry = store.held.get(file);
  if (!entry) {
    entry = fromDisk(file);
    store.held.set(file, entry);
  }
  return entry;
}

/** Brings memory up to date with Sanity. Never throws: old content beats no content. */
export async function syncCmsFromSanity(): Promise<void> {
  try {
    const versions = await fetchCmsVersions();
    for (const [file, version] of Object.entries(versions) as Array<[CmsFile, CmsVersion]>) {
      const current = store.held.get(file)?.version;
      if (current?.count === version.count && current.updatedAt === version.updatedAt) continue;
      // Sanity answers a request without a valid token with an empty list, not
      // an error. A whole content type never really goes to zero.
      if (version.count === 0) {
        console.error(`CMS sync: Sanity returned no ${file}, keeping the copy we have`);
        continue;
      }
      try {
        const next = await fetchCmsFile(file);
        if (next.rows.length > 0) store.held.set(file, next);
      } catch (error) {
        console.error(`CMS sync failed for ${file}, keeping the copy we have`, error);
      }
    }
  } catch (error) {
    console.error("CMS sync failed, keeping the copy we have", error);
  }
}

// Every page that reads content passes through here, so Next also gives those
// pages the 5 minute lifetime and the "cms" tag the Sanity webhook clears.
const checkSanity = unstable_cache(
  async () => {
    // A build reads the files: its workers share no memory, so each would sync.
    if (process.env.NEXT_PHASE !== "phase-production-build") {
      await (store.syncing ??= syncCmsFromSanity().finally(() => {
        store.syncing = null;
      }));
    }
    return Date.now();
  },
  ["cms-sync", store.id],
  { tags: ["cms"], revalidate: 300 }
);

export async function loadCmsRows(file: CmsFile): Promise<Row[]> {
  if (isSanityConfigured()) {
    await checkSanity().catch((error) => console.error("CMS sync check failed", error));
  }
  return held(file).rows;
}
