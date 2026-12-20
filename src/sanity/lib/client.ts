import { createClient } from "next-sanity";
import { apiVersion, dataset, projectId, readToken } from "../env.server";

export const client = createClient({
  projectId: projectId || "placeholder",
  dataset,
  apiVersion,
  // Read through Sanity's CDN. Direct API reads count against the plan's
  // API request quota: it ran out on 2026-12-20, every read failed with 402
  // and the next build shipped without the CMS pages. CDN reads are counted
  // on their own, larger quota. Sanity clears its CDN when a document changes.
  useCdn: true,
  token: readToken || undefined,
  // Local draft preview: SANITY_PREVIEW_DRAFTS=1 in .env.local. Ignored in production builds.
  perspective:
    process.env.NODE_ENV !== "production" && process.env.SANITY_PREVIEW_DRAFTS === "1"
      ? "drafts"
      : "published",
  stega: false,
});
