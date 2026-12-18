import type { ComponentType } from "react";
import type { Metadata } from "next";

type PageProps = {
  params: Promise<Record<string, string>>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export type PageModule = {
  default: ComponentType<PageProps>;
  metadata?: Metadata;
  generateMetadata?: (props: PageProps) => Metadata | Promise<Metadata>;
};

type Loader = () => Promise<unknown>;

/**
 * Every English page that /zh shows in Chinese, by its route under src/app.
 * The Chinese site has no page files of its own for these: the one route in
 * `[...path]` looks the address up here and renders the English page with the
 * language set to Chinese. A new public page needs one line here, and
 * site-locale.test.ts fails until it has one. Pages that come from the CMS
 * need nothing: their `[slug]` route is already listed.
 *
 * The homepage and pricing have their own files in this folder.
 */
export const ZH_ROUTES: Record<string, Loader> = {
  about: () => import("../about/page"),
  alternatives: () => import("../alternatives/page"),
  "alternatives/[slug]": () => import("../alternatives/[slug]/page"),
  blogs: () => import("../blogs/page"),
  "blogs/[slug]": () => import("../blogs/[slug]/page"),
  comparisons: () => import("../comparisons/page"),
  "comparisons/[slug]": () => import("../comparisons/[slug]/page"),
  features: () => import("../features/page"),
  "features/[slug]": () => import("../features/[slug]/page"),
  guides: () => import("../guides/page"),
  help: () => import("../help/page"),
  "help/[slug]": () => import("../help/[slug]/page"),
  integrations: () => import("../integrations/page"),
  "integrations/[slug]": () => import("../integrations/[slug]/page"),
  "linkedin-account-safety": () => import("../linkedin-account-safety/page"),
  "minimum-booking-guarantee": () => import("../minimum-booking-guarantee/page"),
  "privacy-policy": () => import("../privacy-policy/page"),
  security: () => import("../security/page"),
  "terms-of-service": () => import("../terms-of-service/page"),
  tools: () => import("../tools/page"),
  "tools/find-leads": () => import("../tools/find-leads/page"),
  "tools/improve-linkedin-profile": () => import("../tools/improve-linkedin-profile/page"),
  "tools/linkedin-profile-rating": () => import("../tools/linkedin-profile-rating/page"),
  "use-cases": () => import("../use-cases/page"),
  "use-cases/[slug]": () => import("../use-cases/[slug]/page"),
  // Guides sit at the root, one segment deep.
  "[slug]": () => import("../[slug]/page"),
};

export type ZhRoute = {
  route: string;
  params: Record<string, string>;
  load: () => Promise<PageModule>;
};

/** The page for an address under /zh, given as its segments after /zh. A
 *  route with no `[slug]` wins over one with it, as in the file system. */
export function matchZhRoute(segments: string[]): ZhRoute | null {
  const address = segments.join("/");
  const routes = Object.hasOwn(ZH_ROUTES, address)
    ? [address]
    : Object.keys(ZH_ROUTES).filter((route) => route.includes("["));
  for (const route of routes) {
    const parts = route.split("/");
    if (parts.length !== segments.length) continue;
    const params: Record<string, string> = {};
    const matches = parts.every((part, index) => {
      if (!part.startsWith("[")) return part === segments[index];
      params[part.slice(1, -1)] = segments[index]!;
      return true;
    });
    if (matches) return { route, params, load: ZH_ROUTES[route] as () => Promise<PageModule> };
  }
  return null;
}
