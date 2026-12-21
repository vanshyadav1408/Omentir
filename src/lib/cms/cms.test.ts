import { describe, expect, test } from "bun:test";
import { isSeoPageLive } from "@/app/seo-content/types";
import { isBlogLive } from "./index";
import { mapBlogListItem, mapGuide, mapHelpDraft, mapSeoPage, withHelpRelated } from "./mappers";
import { isHostLinkLabel, sameSitePath, splitMarkdownLinks } from "./markdown-links";
import { markdownToPortableText } from "./markdown-to-portable-text";
import { portableTextToMarkdown } from "./portable-text-markdown";

describe("CMS mappers", () => {
  test("drops a feature page that has no sections because empty SEO pages are doorway spam", () => {
    const page = mapSeoPage(
      {
        slug: "lead-finders",
        title: "Lead finders",
        description: "Find buyers.",
        summary: "ICP search.",
        publishedDate: "August 12, 2026",
        updatedDate: "August 12, 2026",
        sections: [],
      },
      "features"
    );
    expect(page).toBeNull();
  });

  test("keeps family-specific connect facts on an integration so the directory does not invent a matrix row", () => {
    const page = mapSeoPage(
      {
        slug: "claude",
        title: "Claude",
        description: "Connect Claude.",
        summary: "Chat operator.",
        publishedDate: "August 12, 2026",
        updatedDate: "August 12, 2026",
        sections: [{ id: "why", heading: "Why", paragraphs: ["Because the workspace is inspectable."] }],
        connect: { surface: "MCP", auth: "Workspace approval", bestFor: "Chat operator" },
      },
      "integrations"
    );
    expect(page?.connect).toEqual({
      surface: "MCP",
      auth: "Workspace approval",
      bestFor: "Chat operator",
    });
  });

  test("resolves help related slugs from the catalog so a missing neighbor cannot ship a broken link", () => {
    const pages = withHelpRelated(
      [
        mapHelpDraft({
          slug: "a",
          question: "Question A?",
          description: "A",
          cluster: "limits",
          publishedDate: "August 19, 2026",
          paragraphs: ["Answer A"],
          faqItems: [],
          relatedSlugs: ["b", "missing"],
        })!,
        mapHelpDraft({
          slug: "b",
          question: "Question B?",
          description: "B",
          cluster: "limits",
          publishedDate: "August 19, 2026",
          paragraphs: ["Answer B"],
          faqItems: [],
          relatedSlugs: [],
        })!,
      ]
    );
    expect(pages[0]?.related).toEqual([{ label: "Question B?", href: "/help/b" }]);
  });

  test("prefers a Sanity CDN banner so an uploaded image replaces the local fallback path", () => {
    const item = mapBlogListItem({
      slug: "introducing-omentir-v2",
      title: "Introducing Omentir v2",
      description: "v2 notes.",
      publishedDate: "August 12, 2026",
      bannerSrc: "/introducing-omentir-v2.avif",
      bannerUrl: "https://cdn.sanity.io/images/xatqbx3d/production/banner.jpg",
      bannerHotspotAlt: "Product screenshot",
    });
    expect(item?.bannerSrc).toBe("/cms-images/banner.jpg");
    expect(item?.bannerAlt).toBe("Product screenshot");
  });

  test("maps a Sanity CDN og image onto SEO pages so heroes are not read from public/seo", () => {
    const page = mapSeoPage(
      {
        slug: "lead-finders",
        title: "Lead finders",
        description: "Find buyers.",
        summary: "ICP search.",
        publishedDate: "August 12, 2026",
        updatedDate: "August 12, 2026",
        sections: [{ id: "why", heading: "Why", paragraphs: ["Because search is the product."] }],
        ogUrl: "https://cdn.sanity.io/images/xatqbx3d/production/lead-finders.avif",
        ogAlt: "Lead finder illustration",
      },
      "features"
    );
    expect(page?.ogImage).toEqual({
      url: "/cms-images/lead-finders.avif",
      width: 1536,
      height: 1024,
      alt: "Lead finder illustration",
    });
  });

  test("ignores a public-folder bannerSrc so hosted pages cannot keep serving /public after migrate", () => {
    const item = mapBlogListItem({
      slug: "introducing-omentir-v2",
      title: "Introducing Omentir v2",
      description: "v2 notes.",
      publishedDate: "August 12, 2026",
      bannerSrc: "/find-your-next-10-customers-banner.avif",
    });
    expect(item?.bannerSrc).toBe("");
  });

  test("serves Sanity images from our own copy so pages make no request to Sanity's CDN", async () => {
    const { isCmsImageUrl, sanityImageUrl } = await import("@/sanity/lib/image");
    const src = sanityImageUrl("https://cdn.sanity.io/images/xatqbx3d/production/banner.avif?w=1200");
    expect(src).toBe("/cms-images/banner.avif");
    // The Next optimizer stays out of the way, so it never has to decode AVIF.
    expect(isCmsImageUrl(src!)).toBe(true);
    expect(sanityImageUrl("/find-your-next-10-customers-banner.avif")).toBeUndefined();
  });

  test("every image the exported content uses is on our server, or the page shows a broken image", async () => {
    const { existsSync, readdirSync, readFileSync } = await import("node:fs");
    const files = new Set<string>();
    for (const name of readdirSync("content/cms")) {
      const text = readFileSync(`content/cms/${name}`, "utf8");
      for (const [url] of text.matchAll(/https:\/\/cdn\.sanity\.io\/images\/[^"?\s\\]+/g)) {
        files.add(url.slice(url.lastIndexOf("/") + 1));
      }
    }
    expect(files.size).toBeGreaterThan(0);
    expect([...files].filter((file) => !existsSync(`public/cms-images/${file}`))).toEqual([]);
  });
});
describe("guide visual blocks", () => {
  const base = {
    slug: "meta-muse-vs-chatgpt-agent-for-sales",
    title: "Meta Muse vs ChatGPT agent",
    description: "Which one to use.",
    cluster: "linkedin",
    publishedDate: "October 2, 2026",
    answer: "Muse for research on your phone.",
  };

  test("keeps a comparison table and steps so a comparison guide shows its grid instead of losing the data", () => {
    const page = mapGuide({
      ...base,
      sections: [
        {
          heading: "Side by side",
          paragraphs: ["Both can draft."],
          table: {
            headers: ["Meta Muse", "ChatGPT"],
            rows: [{ dimension: "Runs overnight", cells: ["Yes", "No"] }],
          },
          steps: [{ title: "Connect", detail: "Add the key." }],
          contrast: { badLabel: "Weak", bad: ["Find me leads"], goodLabel: "Strong", good: ["Heads of sales in Texas"] },
          callout: "Never give the agent your LinkedIn login.",
        },
      ],
    });
    const section = page?.sections[0];
    expect(page?.answer).toBe("Muse for research on your phone.");
    expect(section?.table?.rows[0]?.cells).toEqual(["Yes", "No"]);
    expect(section?.steps).toEqual([{ title: "Connect", detail: "Add the key." }]);
    expect(section?.contrast?.good).toEqual(["Heads of sales in Texas"]);
    expect(section?.callout).toBe("Never give the agent your LinkedIn login.");
  });

  test("drops a table whose rows don't match the headers so cells never land under the wrong product", () => {
    const page = mapGuide({
      ...base,
      sections: [
        {
          heading: "Side by side",
          paragraphs: ["Both can draft."],
          table: {
            headers: ["Meta Muse", "ChatGPT", "Claude"],
            rows: [{ dimension: "Runs overnight", cells: ["Yes", "No"] }],
          },
        },
      ],
    });
    expect(page?.sections[0]?.table).toBeUndefined();
    expect(page?.sections[0]?.paragraphs).toEqual(["Both can draft."]);
  });

  test("drops a one-sided contrast so the page never shows a 'weak' column with nothing to compare against", () => {
    const page = mapGuide({
      ...base,
      sections: [
        {
          heading: "Prompts",
          paragraphs: ["Be specific."],
          contrast: { badLabel: "Weak", bad: ["Find me leads"], goodLabel: "Strong", good: [] },
        },
      ],
    });
    expect(page?.sections[0]?.contrast).toBeUndefined();
  });
});

describe("blog portable text roundtrip", () => {
  test("keeps a heading and a link so migrated posts still have jump targets and internal links", () => {
    const markdown = "## Defining the boundary\n\nRead [account safety](/features/linkedin-account-safety).";
    const blocks = markdownToPortableText(markdown);
    const back = portableTextToMarkdown(blocks);
    expect(back).toContain("## Defining the boundary");
    expect(back).toContain("[account safety](/features/linkedin-account-safety)");
  });

  test("roundtrips a markdown image so body screenshots stay in the CMS instead of becoming a paragraph", () => {
    const markdown = "![API key screen](/agent-api-key-creation.avif)";
    const blocks = markdownToPortableText(markdown);
    expect(blocks[0]).toMatchObject({ _type: "image", src: "/agent-api-key-creation.avif" });
  });

  test("writes a CMS image to markdown as a full URL on our site so .md readers can fetch it", () => {
    const blocks = markdownToPortableText("![API key screen](https://cdn.sanity.io/images/xatqbx3d/production/key.avif)");
    expect(portableTextToMarkdown(blocks)).toContain("![API key screen](https://omentir.com/cms-images/key.avif)");
  });
});

describe("SEO crawl helpers", () => {
  test("keeps a CMS title when article metadata is passed so ALL_BLOGS cannot overwrite a Sanity edit", async () => {
    const { createPageMetadata } = await import("@/app/seo");
    const metadata = createPageMetadata({
      title: "Sanity CMS title",
      description: "Sanity description",
      path: "/blogs/introducing-omentir-v2",
      article: {
        publishedDate: "August 12, 2026",
        updatedDate: "August 12, 2026",
        category: "Updates",
      },
    });
    expect(metadata.title).toBe("Sanity CMS title");
    expect(metadata.description).toBe("Sanity description");
    expect(metadata.openGraph).toMatchObject({ type: "article" });
  });

  test("does not prefix a Sanity CDN banner with the site origin", async () => {
    const { absoluteAssetUrl } = await import("@/app/seo");
    expect(absoluteAssetUrl("https://cdn.sanity.io/images/xatqbx3d/production/banner.jpg")).toBe(
      "https://cdn.sanity.io/images/xatqbx3d/production/banner.jpg"
    );
    expect(absoluteAssetUrl("/find-your-next-10-customers-banner.avif")).toContain(
      "/find-your-next-10-customers-banner.avif"
    );
  });

  test("drops Sanity transform query strings so Search Console does not treat image:loc `&` as an unknown XML entity", async () => {
    const { sitemapImageUrl } = await import("@/app/seo");
    expect(
      sitemapImageUrl(
        "https://cdn.sanity.io/images/xatqbx3d/production/banner.avif?w=1600&auto=format"
      )
    ).toBe("https://cdn.sanity.io/images/xatqbx3d/production/banner.avif");
  });
});

describe("portable text heading ids", () => {
  test("reads nested React children so TOC jump links still match rendered h2 ids", async () => {
    const { headingId, headingIdFromBlock, tocFromBody } = await import("./portable-text-toc");
    const nested = [{ props: { children: [{ props: { children: "Defining the boundary" } }] } }];
    expect(headingId(nested)).toBe("defining-the-boundary");

    const blocks = markdownToPortableText("## Defining the boundary\n\nBody copy.");
    const heading = blocks.find((block) => block._type === "block" && block.style === "h2");
    expect(headingIdFromBlock(heading)).toBe("defining-the-boundary");
    expect(tocFromBody(blocks)[0]?.id).toBe("defining-the-boundary");
  });

  test("turns a markdown H1 into H2 so the page template keeps the only H1 for SEO", () => {
    const blocks = markdownToPortableText("# Page title\n\nLeft aligned body.");
    const heading = blocks.find((block) => block._type === "block" && "style" in block);
    expect(heading).toMatchObject({ style: "h2" });
    expect(blocks.some((block) => block._type === "block" && "style" in block && block.style === "h1")).toBe(
      false
    );
  });

  test("drops a migrated FAQ heading so the template does not render two FAQ h2s", async () => {
    const { withoutFaqHeadings, tocFromBody } = await import("./portable-text-toc");
    const blocks = markdownToPortableText(
      "## New pricing\n\nPro is $49.\n\n## Frequently asked questions\n\nWhat is v2?"
    );
    const body = withoutFaqHeadings(blocks);
    expect(tocFromBody(body).map((item) => item.label)).toEqual(["New pricing"]);
  });
});

describe("markdown table links", () => {
  test("keeps the words around a tool link so a job row still reads as a sentence", () => {
    expect(
      splitMarkdownLinks("[Cursor](https://cursor.com) or [Claude Code](https://claude.com/product/claude-code)")
    ).toEqual([
      { type: "link", text: "Cursor", href: "https://cursor.com" },
      { type: "text", text: " or " },
      { type: "link", text: "Claude Code", href: "https://claude.com/product/claude-code" },
    ]);
  });

  test("leaves unfinished brackets as copy so a broken cell does not swallow the rest of the row", () => {
    expect(splitMarkdownLinks("See [RankBull](https://rankbull.io) and [unfinished")).toEqual([
      { type: "text", text: "See " },
      { type: "link", text: "RankBull", href: "https://rankbull.io" },
      { type: "text", text: " and [unfinished" },
    ]);
  });

  test("treats host labels as host so leftover domain text is classified separately from product names", () => {
    expect(isHostLinkLabel("cursor.com")).toBe(true);
    expect(isHostLinkLabel("rankbull.io/tools")).toBe(true);
    expect(isHostLinkLabel("Cursor")).toBe(false);
    expect(isHostLinkLabel("Build the product")).toBe(false);
  });

  test("keeps omentir.com on this origin so a product name does not open a second Omentir tab", () => {
    expect(sameSitePath("/blogs/ai-saas-ready-before-outbound")).toBe(
      "/blogs/ai-saas-ready-before-outbound"
    );
    expect(sameSitePath("#build-the-product")).toBe("#build-the-product");
    expect(sameSitePath("https://omentir.com")).toBe("/");
    expect(sameSitePath("https://www.omentir.com/signup")).toBe("/signup");
    expect(sameSitePath("https://mintlify.com")).toBe(null);
  });
});

describe("release date filtering", () => {
  test("fails closed when a CMS publication date is invalid so typos cannot enter indexes", () => {
    expect(isBlogLive({ publishedDate: "not-a-date" })).toBe(false);
    expect(isSeoPageLive({ publishedDate: "not-a-date" })).toBe(false);
  });
});
