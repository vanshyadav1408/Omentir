import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getGuide } from "@/lib/cms";
import { setRequestLocale } from "../../site-locale-request";
import { installZhRendering, zhMetadata } from "../../site-zh-render";
import { matchZhRoute } from "../routes";

type Props = {
  params: Promise<{ path: string[] }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

// Nothing is built ahead of time. A Chinese page is rendered on its first
// visit and then cached, like the English CMS pages on the server.
export const dynamicParams = true;

export function generateStaticParams() {
  return [];
}

/** The English page this address shows in Chinese. An address with no such
 *  page (the app, sign-in, a guide that does not exist) goes to the English
 *  address, so a link written for /zh never dead-ends. */
async function resolve(segments: string[]) {
  setRequestLocale("zh");
  installZhRendering();
  const englishPath = `/${segments.join("/")}`;
  const route = matchZhRoute(segments);
  if (!route) return { englishPath };
  if (route.route === "[slug]" && !(await getGuide(route.params.slug!))) return { englishPath };
  return { englishPath, route, page: await route.load() };
}

// Only the page redirects. A redirect from here as well reaches the browser
// as one Location header holding the address twice, which is no address.
export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const { englishPath, route, page } = await resolve((await params).path);
  if (!route) return {};
  const props = { params: Promise.resolve(route.params), searchParams };
  const metadata = page.generateMetadata ? await page.generateMetadata(props) : (page.metadata ?? {});
  return zhMetadata(metadata, englishPath);
}

export default async function ZhPage({ params, searchParams }: Props) {
  const { englishPath, route, page } = await resolve((await params).path);
  // The proxy has already sent away every /zh address the site knows has no
  // Chinese page. This is the rest: one that looks like a public page and is
  // not. Do not move those here; see the note in src/proxy.ts.
  if (!route) redirect(englishPath);
  const Page = page.default;
  return <Page params={Promise.resolve(route.params)} searchParams={searchParams} />;
}
