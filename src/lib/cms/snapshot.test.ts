import { beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The December 2026 outage: one Sanity request per page used up the monthly
// quota, then every failed read became a missing page. These tests hold the two
// promises that prevent it: requests do not grow with pages, and a bad answer
// from Sanity never removes content.
type Version = { count: number; updatedAt: string | null };
const FILES = ["seo", "blogs", "help", "guides", "legal", "translations"];
let requests: string[] = [];
let versions: Record<string, Version> = {};
let failWith: Error | null = null;

mock.module("@/sanity/env", () => ({ isSanityConfigured: () => true }));
// Next's 5 minute cache is not running here, so each load is a fresh check.
mock.module("next/cache", () => ({ unstable_cache: (load: () => Promise<unknown>) => load }));
mock.module("./snapshot-source", () => ({
  CMS_FILES: FILES,
  fetchCmsVersions: async () => {
    requests.push("versions");
    if (failWith) throw failWith;
    return structuredClone(versions);
  },
  fetchCmsFile: async (file: string) => {
    requests.push(file);
    return { version: { ...versions[file] }, rows: [{ slug: `${file}@${versions[file].updatedAt}` }] };
  },
}));

const { loadCmsRows } = await import("./snapshot");

beforeEach(async () => {
  failWith = null;
  versions = Object.fromEntries(FILES.map((file) => [file, { count: 1, updatedAt: "t1" }]));
  await loadCmsRows("blogs");
  requests = [];
});

describe("CMS snapshot", () => {
  test("an unchanged check costs one request, whatever is read afterwards", async () => {
    await loadCmsRows("guides");
    expect(requests).toEqual(["versions"]);
  });

  test("pages rendering at the same moment share one check", async () => {
    await Promise.all(Array.from({ length: 50 }, () => loadCmsRows("blogs")));
    expect(requests).toEqual(["versions"]);
  });

  test("a Studio edit downloads only the content type that changed, and shows up", async () => {
    versions.guides = { count: 1, updatedAt: "t2" };
    expect(await loadCmsRows("guides")).toEqual([{ slug: "guides@t2" }]);
    expect(requests).toEqual(["versions", "guides"]);
  });

  test("a deletion is noticed even though no remaining document changed", async () => {
    versions.blogs = { count: 2, updatedAt: "t1" };
    await loadCmsRows("blogs");
    expect(requests).toEqual(["versions", "blogs"]);
  });

  test("keeps every page when the quota is used up", async () => {
    const before = await loadCmsRows("blogs");
    failWith = new Error("402: request quota used up");
    expect(await loadCmsRows("blogs")).toEqual(before);
    expect(before.length).toBeGreaterThan(0);
  });

  test("keeps every page when a missing token makes the dataset look empty", async () => {
    const before = await loadCmsRows("blogs");
    versions = Object.fromEntries(FILES.map((file) => [file, { count: 0, updatedAt: null }]));
    expect(await loadCmsRows("blogs")).toEqual(before);
  });

  // The content is in Sanity, not in the repo. A fresh checkout, or a
  // self-hosted copy with no Sanity project, has no download and must still run.
  test("a machine with no downloaded copy starts with no pages, then fills from Sanity", async () => {
    const store = (globalThis as unknown as { omentirCms: { held: Map<string, unknown> } }).omentirCms;
    const home = process.cwd();
    store.held.clear();
    failWith = new Error("Sanity unreachable");
    process.chdir(mkdtempSync(join(tmpdir(), "no-cms-download-")));
    try {
      expect(await loadCmsRows("blogs")).toEqual([]);
    } finally {
      process.chdir(home);
    }
    failWith = null;
    expect(await loadCmsRows("blogs")).toEqual([{ slug: "blogs@t1" }]);
  });

  test("a build makes no request at all: it reads the files", async () => {
    process.env.NEXT_PHASE = "phase-production-build";
    try {
      await loadCmsRows("blogs");
    } finally {
      delete process.env.NEXT_PHASE;
    }
    expect(requests).toEqual([]);
  });
});
