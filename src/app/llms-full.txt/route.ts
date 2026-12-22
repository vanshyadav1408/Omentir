import { NextResponse } from "next/server";
import { ALL_TOOLS } from "@/app/tools/tools-data";
import { liveSeoPages } from "@/app/seo-content/types";
import {
  guidePageToMarkdown,
  helpPageToMarkdown,
  seoPageToMarkdown,
  toolPageMarkdown,
} from "@/lib/public-page-markdown";
import { defaultDescription, siteUrl } from "@/app/seo";
import { atTodaysPrice } from "@/lib/whop-plan-selection";
import { getBlogs, getGuides, getHelpPages, getSeoPages, isBlogLive } from "@/lib/cms";

// Five minutes, matching the CMS data cache, so a Sanity publish shows up here
// even when the publish webhook doesn't fire.
export const revalidate = 300;

export async function GET() {
  const [allBlogs, features, useCases, comparisons, alternatives, integrations, guides, help] =
    await Promise.all([
      getBlogs(),
      getSeoPages("features"),
      getSeoPages("use-cases"),
      getSeoPages("comparisons"),
      getSeoPages("alternatives"),
      getSeoPages("integrations"),
      getGuides(),
      getHelpPages(),
    ]);

  const blogs = allBlogs
    .filter((blog) => isBlogLive(blog))
    .sort(
      (a, b) =>
        new Date(`${b.publishedDate} UTC`).getTime() -
          new Date(`${a.publishedDate} UTC`).getTime() ||
        a.title.localeCompare(b.title)
    )
    .map(
      (blog) =>
        `## ${blog.title}

URL: ${siteUrl}/blogs/${blog.slug}
Markdown: ${siteUrl}/blogs/${blog.slug}.md
Category: ${blog.category}
Published: ${blog.publishedDate}

${blog.description}`
    )
    .join("\n\n");

  const featurePages = liveSeoPages(features)
    .map((page) => seoPageToMarkdown("/features", page))
    .join("\n\n");
  const useCasePages = liveSeoPages(useCases)
    .map((page) => seoPageToMarkdown("/use-cases", page))
    .join("\n\n");
  const comparisonPages = liveSeoPages(comparisons)
    .map((page) => seoPageToMarkdown("/comparisons", page))
    .join("\n\n");
  const alternativePages = liveSeoPages(alternatives)
    .map((page) => seoPageToMarkdown("/alternatives", page))
    .join("\n\n");
  const integrationPages = liveSeoPages(integrations)
    .map((page) => seoPageToMarkdown("/integrations", page))
    .join("\n\n");
  const guidePages = liveSeoPages(guides)
    .map((page) => guidePageToMarkdown(page))
    .join("\n\n");
  const helpPages = liveSeoPages(help)
    .map((page) => helpPageToMarkdown(page))
    .join("\n\n");
  const tools = ALL_TOOLS.map((tool) => toolPageMarkdown(tool.href))
    .filter((page): page is string => Boolean(page))
    .join("\n\n");

  const body = `# Omentir

> ${defaultDescription}

This is the long-form machine index for Omentir. Use ${siteUrl}/llms.txt for the compact directory. Use this file when you need page-level facts without scraping HTML. Every public HTML page also has a markdown twin at the same path with .md appended (homepage: ${siteUrl}/index.md). Prefer those twins when citing a page. Each content page ends with a signup link.

Omentir is an AI sales outreach workspace for B2B founders, SDRs, solo operators, and small sales teams. It finds potential customers, personalizes LinkedIn outreach from the user's own account, and helps turn interested replies into booked demos.

The product is open source under the MIT license: https://github.com/vanshyadav1408/Omentir. The hosted product at ${siteUrl} runs the same code.

## How agents should use this site

- Public marketing, legal, and blog pages may be read and cited.
- Authenticated workspace data must go through MCP (${siteUrl}/api/agent/v1/mcp) or REST (${siteUrl}/api/agent/v1/*), never by scraping /overview, /leads, or /messages.
- Compact capability map: ${siteUrl}/agent.json
- Human MCP setup: ${siteUrl}/integrations/mcp
- Per-client setup: ${siteUrl}/integrations
- Tool and guardrail guide: ${siteUrl}/agents.md
- OpenAPI: ${siteUrl}/api/agent/v1/openapi.json
- Canonical URL list: ${siteUrl}/sitemap.xml

Agents can switch the same token to another workspace the owner already has. They cannot create Omentir accounts, buy or change subscriptions, connect LinkedIn, create or delete workspaces, or mint API keys.

## Product facts

- Category: AI sales outreach software, LinkedIn-first.
- Audience: B2B founders, SDRs, solo operators, and small sales teams.
- Core motion: product context (Workspace) → lead discovery (classic ICP finders or Steal Customers) → human-paced LinkedIn outreach → reply handling.
- Steal Customers: competitor company and employee posts → commenters become leads with engagement context.
- Pricing: ${atTodaysPrice("Pro is $49 for a new customer's first 2 months, then $49/month.")} Enterprise adds unlimited users, unlimited LinkedIn accounts, SSO, dedicated onboarding, and priority support. See ${siteUrl}/pricing.
- Guarantee: minimum of three bookings per week or you pay nothing, subject to ${siteUrl}/minimum-booking-guarantee.
- License: MIT. Self-host with Docker or use the hosted product.

## Feature pages

${featurePages}

## Use cases

${useCasePages}

## Alternative pages

${comparisonPages}

## Tool roundups

${alternativePages}

## Integration pages

${integrationPages}

## Search guides

${guidePages}

## Free tools

${tools}

## Help

${helpPages}

## Blog library

${blogs}

## Legal

- ${siteUrl}/minimum-booking-guarantee.md
- ${siteUrl}/privacy-policy.md
- ${siteUrl}/terms-of-service.md
`;

  return new NextResponse(body, {
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}
