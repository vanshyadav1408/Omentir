import Link from "next/link";
import { FEATURE_NAV_ITEMS, type FeatureNavIcon } from "../feature-nav";
import type { SeoContentPage } from "../seo-content/types";
import SquircleIcon, { type SquircleTone } from "../squircle-icon";

/* Features grouped by the job they do, each with its nav icon. A page
   published in Sanity that no group lists still shows, under "More". */
const GROUPS: ReadonlyArray<{ title: string; tone: SquircleTone; slugs: readonly string[] }> = [
  {
    title: "Find buyers",
    tone: "blue",
    slugs: ["lead-finders", "steal-customers", "lead-groups-and-scoring", "workspace"],
  },
  {
    title: "Reach out",
    tone: "lavender",
    slugs: ["ai-linkedin-outreach", "campaigns-and-send-windows", "demo-booking"],
  },
  { title: "Handle replies", tone: "mint", slugs: ["unified-inbox", "reply-drafts"] },
  {
    title: "Protect your account",
    tone: "orange",
    slugs: ["linkedin-account-safety", "linkedin-warmup"],
  },
  {
    title: "Build on Omentir",
    tone: "lime",
    slugs: ["agent-api-and-mcp", "open-source-self-hosting"],
  },
];

const ICONS = new Map<string, FeatureNavIcon>(
  FEATURE_NAV_ITEMS.map((item) => [item.href.replace("/features/", ""), item.icon]),
);

export default function FeaturesDirectory({ pages }: { pages: readonly SeoContentPage[] }) {
  const bySlug = new Map(pages.map((page) => [page.slug, page]));
  const listed = new Set(GROUPS.flatMap((group) => group.slugs));
  const groups = [
    ...GROUPS.map((group) => ({
      ...group,
      pages: group.slugs.flatMap((slug) => bySlug.get(slug) ?? []),
    })),
    {
      title: "More",
      tone: "muted" as SquircleTone,
      pages: pages.filter((page) => !listed.has(page.slug)),
    },
  ].filter((group) => group.pages.length > 0);

  return (
    <div className="feat-dir">
      {groups.map((group) => (
        <section key={group.title} className="feat-dir-group" aria-label={group.title}>
          <h2 className="feat-dir-title">{group.title}</h2>
          <ul className="feat-dir-cards">
            {group.pages.map((page) => (
              <li key={page.slug}>
                <Link href={`/features/${page.slug}`} className="feat-dir-card">
                  <SquircleIcon icon={ICONS.get(page.slug) ?? "product"} tone={group.tone} size={40} />
                  <span className="min-w-0">
                    <span className="feat-dir-name">{page.title}</span>
                    <span className="feat-dir-note">{page.summary}</span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
